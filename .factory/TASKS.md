# VeriFact (`vf`) - Vertical-Slice PR DAG

Every slice follows strict TDD (write failing tests first, verify failure, implement minimal passing code), keeps `.factory/HANDOFF.md` at or below 40 lines, and passes independent review by `Adversarial QA & Reviewer` before merge.

## PR #1: Scaffold, Host Judge Store, Policy Engine & Ed25519 DPAPI/Keychain Signer
- **Branch:** `feat/pr1-scaffold-host-store-signer`
- **Depends on:** None
- **Deliverables:**
  - TypeScript + Node (`>=22`) package scaffold (`package.json`, `tsconfig.json`, Vitest test runner, ESLint/typecheck, GitHub Actions CI for Windows + macOS, `.env.example`, CLI entry point `bin/vf.ts`).
  - External Host Judge Store manager (`%LOCALAPPDATA%\VeriFact\projects\<repo-id>\` on Windows, Application Support on macOS) refusing any repo-internal path.
  - Ed25519 key generation, Windows DPAPI (`ProtectedData` via PowerShell/.NET interop) + macOS Keychain sealing, canonical JSON record signer, and `vf init` + `vf verify <task-id>` + `vf doctor`.
  - Unit & integration TDD tests covering canonical JSON signing, single-byte tamper detection, and fail-closed host store validation (Attack Rule #1 & #6 foundation).

## PR #2: Room Driver Interface, Hardened Container Driver, Host Credential Proxy & Step 0 7-Proof Suite (`vf prove`)
- **Branch:** `feat/pr2-rooms-proxy-step0-prove`
- **Depends on:** PR #1
- **Deliverables:**
  - 5-method `RoomDriver` interface (`create`, `copyIn`, `run`, `copyOut`, `destroy`) with `HardenedContainerDriver` (primary Option A) and `SbxDriver` (optional Option B with global network snapshot/restore).
  - Host Credential-Injecting Proxy (`src/proxy/credential-proxy.ts`) enforcing domain allowlist, injecting `ANTHROPIC_API_KEY` on the host side without exposing keys inside rooms, and tracking token/spend usage against the `$2.50` cap.
  - `vf prove` command executing all 7 Step 0 throwaway proofs against live Docker rooms on Windows 11 and writing a signed platform proof report.
  - TDD tests + live Docker integration checks for all 7 proofs.

## PR #3: Pre-Copy Secret Scanner, Patch Risk Classifier & Offline Dependency Prep Room
- **Branch:** `feat/pr3-scanner-risk-offline-deps`
- **Depends on:** PR #2
- **Deliverables:**
  - `git archive` starting-commit exporter (excluding `.env` and untracked/ignored files) paired with the fail-closed Secret Scanner (tracked sensitive filenames + credential regexes + Shannon entropy detector + host `policy.json` SHA-256 allowlist).
  - Deterministic Patch Risk Classifier (`Low`, `Normal`, `High`) evaluating touched file globs, protected check paths, dependency manifests/lockfiles, and size caps (`> 40` files or `> 1,500` lines).
  - Offline Dependency Prep room for Node (`npm`/`pnpm`/`yarn`) and Python (`pip`/`uv`) producing hash-verified dependency tarballs cached in host `deps-cache/`, plus High-Risk interactive approval gate on dependency diffs.
  - TDD tests covering secret detection, risk escalation, and offline Node/Python dependency archive creation and injection.

## PR #4: Examiner Room, Offline Multi-User Judge Room & Strict Verdict Parser
- **Branch:** `feat/pr4-examiner-judge-verdict`
- **Depends on:** PR #3
- **Deliverables:**
  - Examiner room workflow drafting hidden tests with requirement labels from task + starting commit, with human review/edit/approval gate storing approved tests in host `hidden-tests/`.
  - Offline Judge container execution (`--network=none`, empty env, `runner_app` unprivileged user for code under test, root-owned `judge_guard` runner for hidden tests, expected test count validation).
  - Strict Verdict Parser (`pass`, `fail`, `could_not_check`) and Redacted Retry Formatter (returning only unmet requirement label + failure category, stripping stack traces, file paths, and expected values).
  - TDD tests proving forged stdout `"VERDICT: PASS"` is rejected, missing test counts fail closed as `"could_not_check"`, and hidden test contents remain unreadable to code under test.

## PR #5: End-to-End Controller Loop (`vf run`, `vf apply`, `vf list`, `vf inspect`), Proof Generator & Mistakes-to-Checks
- **Branch:** `feat/pr5-controller-proof-mistakes`
- **Status (2026-12-05):** PR #10 open, awaiting independent QA; not merged. Full live suite on `22d94c8`: 1734 passed, 18 skipped, 0 failed. Unit-only reruns on a slow host had timing failures (details and next action in `HANDOFF.md`). The line-ending follow-up below is built in this PR. Not built here: visible checks through the harness, Python judge image, digest-pinned images, replay scaling, `vf attacks`.
- **Depends on:** PR #4
- **Deliverables:**
  - Full 8-step `vf run "<task>"` controller loop integrating Claude Code CLI adapter (`src/agents/claude-code.ts`) and pluggable adapter interface for Codex, with hard 3-attempt, 10m Builder, 5m Judge, and `$2.50` cost circuit breakers.
  - 1-page Proof Generator outputting `records/<task-id>/proof.md` and self-contained `records/<task-id>/proof.html` (both listed as signed artifacts in `record.json`) (diff summary, checked vs unchecked items, check isolation mode, risk tier, attempts, duration, cost, signature status).
  - `vf apply <task-id>`, `vf list`, `vf inspect <task-id>`, and Mistakes-to-Checks workflow (proposing candidate checks to `pending-checks/` after 2+ failures and flagging checks idle for 20+ runs).
  - End-to-end TDD tests of the full task lifecycle across Low, Normal, and High risk tasks.
  - Carried over from PR #4 (Chief rulings on QA rounds 4 to 6):
    - Judge detection (a patch that behaves only when it sees the Judge) cannot be prevented by a black-box judge. Randomize the runtime mount path per run and strip obvious env and path hints as a partial mitigation; add an honest caveat to the SPEC "0 cheats" target; README and case study state the threat model plainly ("no cheat we can detect gets through").
    - Late exit: code that throws correctly, then exits about 8 ms or more later, satisfies a negative assertion.
    - Forged replies with an observed request id: needs code under test out of the worker's process. No new strike: a forged reply adds no capability beyond a patch detecting it is being judged, which is already covered by the judge-detection limit (round 5 ruling, upheld round 7).
    - Empty-workspace control: run each hidden test against an empty workspace; one that still passes proves nothing. (Built in PR #5 slice 3.)
    - Draft and positive-assertion checks are text-based: a negative test written as `try/catch` counts as positive, and `doesNotMatch` on a command's output passes an exit(0) stub. The empty-workspace control is the answer. (Built in PR #5 slice 3; remaining limits in `SPEC.md` section 8, limit 10.)
    - Replay budget: scale the Judge limit with the number of execs, or replay in parallel (20 CLI tests take about 66 s of 300 s).
    - Side effects in a test that does not check the command's exit code are still accepted as evidence (build steps and stateful commands need this). Since slice 3 the draft screen refuses a test that also asserts on that command, if it asserts on a call or get too.
    - Out-of-process split of the worker and the code under test (plan: "PR #5 slice 2" below). Defect V closes the inspector route only: same-uid access to the worker through `/proc/<pid>/fd` and worker memory stays open and untested. Also open: a signal handler the code installs itself, `execve`, a native addon, and an in-process `inspector.Session` in the main thread (the code driving itself). `--permission` is not a substitute. Measured for `execArgv: []` only (Node 22.23.5, plain container, with `--allow-worker` and `--allow-child-process`): the thread still opened a debugger in itself, and its `connectToMainThread` call aborted the whole process, so it did not reach the main thread. With default thread options both were denied. It also prints SecurityWarnings on stderr.
    - Show Examiner `warnings` and `rejected` drafts in the `vf run` approval prompt.
    - Visible checks through the harness and worker; sign `suiteDigest` in the task record; Python judge image; live Claude Code adapter; digest-pinned images; Windows symlink patches.

### PR #5 slice 2: out-of-process split
- **Status (2026-12-04):** done. PR #8 passed QA on `240db8c` and is squash-merged into `main` at `80eedb9`. No active PR or blocker. Checks and next slice are in `HANDOFF.md`. Next action: wait for the Chief's dispatch.
- **Goal:** no code under test runs in the process that speaks the harness protocol, and no command can signal, debug, or read the memory or file descriptors of the process that answers a call.
- **Built:** the host broker (`pairHarness`) ends the harness protocol with its own ids and bounded JSON lines; one code host per attempt (uid 10001); each command is a `docker exec` as uid 10003, group 10001; wipe, lockdown and the idle check cover both untrusted uids; command faults are never exit codes. Details in `SPEC.md` sections 3 and 8.
- **Chief rulings:** V guards stay; shared group 10001 with umask 002 on the two untrusted processes only; no kill between commands, so same-uid leftovers inside one attempt are an accepted limit; teardown between attempts kills both untrusted uids, wipes and verifies; loopback between untrusted processes is not blocked; exit codes 125 to 127 and 129 to 192 are faults; scale the Judge limit or parallelize if the three-command case passes 250 s.
- **Unproven limits (Chief ruling):** code host memory (refused by the kernel on `31389ba` too) and a process surviving into the next attempt (already cleaned on `31389ba`). A reply forged from inside the code host is the approved self-lying limit.
- **Open, live suite reliability:** one full run on `ec4de10` gave a correct CLI patch `could_not_check` because a replay did not finish (cause unconfirmed; in that start-up window a Judge run took up to 45 s against about 10 s later, and a replay is limited to the larger of 10 s and three times the first attempt). Record why a replay did not finish before changing any limit. Chief ruling: a separate follow-up (add the reason a replay failed to the log), not a PR #8 blocker. QA also saw `tests/holdout/pr1-holdout.test.ts` "rejects every single-byte flip" pass its 30 s limit once under load (39 s, about 3 s alone, file unchanged from base).
- **QA fixes (live):** `T marker by file mode` and `T a signal to the worker` now expect `fail` (Chief approved; QA found neither can forge `pass`). New in `judge-split-live.test.ts`: a command is refused the code host (red on `31389ba`), and `mkdtemp` directories are private both ways (red on `31389ba`).
- **Relabeled, `judge-evidence-live.test.ts`:** the five `V parent id 0` cases (signals the worker, exit code unchecked and checked; `_debugProcess`; handler removed; handler replaced) and `V control, parent id 0`. They never reach the code host and test neither the guards nor the split. Of the other V cases, QA's run with the guards removed (`1adf381`) turned seven red (the worker signals itself while loading; loaded code opens the known port; opened quietly through `process.binding`; opened quietly in a worker thread; `inspector.open` with stderr closed; a signal before the worker can handle it; `NODE_OPTIONS` in the worker). Five stayed green (`inspector.open`, open then close, and in a worker thread beside a right answer; `NODE_OPTIONS` in the harness; a real failure stays fail), so they are not shown to depend on them.
- **Unit runner, `tests/unit/debugger-attacks.test.ts`:** the four patches that use `process.ppid` are told the code host's id by a preload. Assertions are unchanged. This models a process of the code host's uid and says nothing about a Judge command (QA: acceptable). What a command leaves running now ends with the code host, and the run waits for it: Windows CI failed once removing a directory under such a process (the race reproduces on `31389ba`). QA then found Windows refusing the removal for some milliseconds after that wait (strike 1, test code): a retry of 500 ms was added on `EPERM` (Node 24 and 25) and `EBUSY` (Node 22). A loaded copy then outlasted it (QA, strike 2): the retry is now 5 s at most, and a run also waits for the code host and harness to close. The wait for command processes is still proven by the still-running check, since the longer retry would hide its absence from the removal.

### PR #5 slice 3: per-requirement evidence rule, empty-workspace control, replay reasons
- **Branch:** `feat/pr5-evidence-empty-workspace` off `80eedb9` (merged and deleted).
- **Status (2026-12-04):** done. PR #9 passed QA on `6916842` (`PRR_kwDOV-cmIc8AAAABcR_l1Q`) and is squash-merged into `main` at `4dcd774`. No active PR or blocker. Checks and next slice are in `HANDOFF.md`.
- **Defect Y (strike 1):** a replay in which a command faulted counted as evidence, so a run could pass while `replays` logged the unfinished replay. A timeout, a failed start, no exit code (killed or over the output limit) and exit codes 129 to 192 now leave a replay unfinished (`could_not_check`); 125 to 127 stay an answer (Chief ruling).
- **Defect W (strike 1):** every passing hidden test also runs against an empty workspace; a pass there, or a run that does not finish there, is `could_not_check`. A test that only runs commands and passes without each of them is `could_not_check` too. Live tests cover the seven vacuous forms with a same-run control, red on `80eedb9`.
- **Per requirement:** one requirement per hidden test, in the Examiner prompt and `draft-screen.ts`. The old side-effect rule (T) now applies only to a test that also calls or gets; command-only tests pass state between commands (quiet command read back, todo `add` then `list`).
- **Open for the Chief:** a command's effect read through `call`/`get` beside that command's checked exit code stays `could_not_check` and is refused at drafting. It has the same shape as T's marker, so no rule can accept one and refuse the other without new draft syntax. A marker passed between two commands now passes (same shape as `add` then `list`).
- **Replay reasons:** `JudgeOutcome.replays` records timeout, fault, or not repeated, with elapsed time and limit. No limit was changed.

### Follow-up (separate, non-blocking, not in PR #9): patched line endings
- **Status (2026-12-05):** done in PR #10 (`3647919`, proved red on `4dcd774` for added and modified files).

### PR #5 slice 4: controller loop, proof generator, mistakes-to-checks
- **Branch:** `feat/pr5-controller-proof-mistakes` off `4dcd774` (merged and deleted).
- **Status (2026-12-05):** done. PR #10 passed QA on `4d3e5a4` (0 strikes) and auto-merged into `main` at `3647919`.
- **Non-blocking follow-ups routed to PR #6:** N1 (`src/risk/risk-classifier.ts` line 76 whitespace separator for sensitive filenames with spaces), N2 (Builder timeout reporting timeout instead of `$2.50` cap), N3 (clean temp export dir on Ctrl+C).
- **Separate tracked follow-ups:** PR #2 host credential proxy inspecting/rejecting direct API web-search/fetch tool payloads; N4 fail-fast on non-TTY before Examiner; dev-only `cross-spawn` lint advisory.

## PR #6: 11 Automated TDD Attack Tests (`vf attacks`), Golden Eval Benchmark Suite & Showcase Kit
- **Branch (code & evals):** `feat/pr6-attacks-evals` off `3647919` (merged and deleted).
- **Status (2026-12-05, code & evals):** done. PR #11 passed QA on `b7a42a1` (0 strikes, `pullrequestreview-6201224563`) and auto-merged into `main` at `bc729e5` (`vf attacks` 11/11, 12-scenario evals 36/36, N1–N3 fixed).
- **Not measured:** real model cost, human review time, p95/schema rate, and macOS rooms (evals use a scripted agent and stand-in model).
- **Non-blocking follow-ups (from PR #11 QA):** A08 proxy routes guard-off control; fresh-room/by-address tests for A07/A08; pre-existing `sign_in`/`sign_up` path globs rate Normal; add p95/schema rate to evals before any p95 claim; interrupted `vf run` record.
- **Remaining PR #6 slice (Showcase & Public Release Packet, on-demand Release, Infra & Showcase Engineer):**
  - Excalidraw architecture diagram, hype-free `README.md` (with 10-minute quickstart and custom check/agent plugin guide), `CASE-STUDY.md` conforming to `constitution.md` writing rules and strictly citing measured numbers from `bc729e5`, rollback plan, and Launch Asset Pack for Richard's explicit public-release approval gate.
- **Showcase slice status (2026-12-05):** done. PR #12 passed QA on `1f38271` (0 strikes, `pullrequestreview-6201558595`) and auto-merged into `main` at `e96abe2`. Richard's approval for the public flip is still open.
- **Packet polish (2026-12-05):** `feat/pr6-release-packet-polish` off `e96abe2`, docs and `.factory/` only: post-merge status, QA findings F1, F2, F3, F5, F6. Needs its own QA verdict before merge.
- **Owner decisions before a public flip:** keep or delete `rt/pr5-oop-split-attacks` and `docs/pr5-per-requirement-evidence`; accept or remove the personal email in history; GitHub Actions logs are unscanned.
- **Release follow-up:** update the lockfile for the `cross-spawn` and `minimatch` advisories before a public flip.
