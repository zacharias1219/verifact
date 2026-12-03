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
    - Empty-workspace control: run each hidden test against an empty workspace; one that still passes proves nothing.
    - Draft and positive-assertion checks are text-based: a negative test written as `try/catch` counts as positive, and `doesNotMatch` on a command's output passes an exit(0) stub. The empty-workspace control is the answer.
    - Replay budget: scale the Judge limit with the number of execs, or replay in parallel (20 CLI tests take about 66 s of 300 s).
    - Side effects in a test that does not check the command's exit code are still accepted as evidence (build steps and stateful commands need this).
    - Out-of-process split of the worker and the code under test (plan: "PR #5 slice 2" below). Defect V closes the inspector route only: same-uid access to the worker through `/proc/<pid>/fd` and worker memory stays open and untested. Also open: a signal handler the code installs itself, `execve`, a native addon, and an in-process `inspector.Session` in the main thread (the code driving itself). `--permission` is not a substitute. Measured for `execArgv: []` only (Node 22.23.5, plain container, with `--allow-worker` and `--allow-child-process`): the thread still opened a debugger in itself, and its `connectToMainThread` call aborted the whole process, so it did not reach the main thread. With default thread options both were denied. It also prints SecurityWarnings on stderr.
    - Show Examiner `warnings` and `rejected` drafts in the `vf run` approval prompt.
    - Visible checks through the harness and worker; sign `suiteDigest` in the task record; Python judge image; live Claude Code adapter; digest-pinned images; Windows symlink patches.

### PR #5 slice 2: out-of-process split (plan only; implementation starts after V merges)
- **Status (2026-12-03):** V merged; implementation started 2026-11-30 and was stopped by Chief. Draft uncommitted on top of `411f1a5`; checks, blockers and next action are in `HANDOFF.md`. Resume only on a new Chief brief.
- **Branch:** `feat/pr5-out-of-process-split`. **Depends on:** PR #5 slice 1 (defect V) merged after a QA PASS.
- **Goal:** no code under test runs in the process that speaks the harness protocol, and no process of one request can signal, debug, or read the memory or file descriptors of the process that answers another.
- **Proposed shape:** the host broker (`pairHarness`) ends the harness protocol. It already sits between both pipes and handles data only, so no code under test runs on the host. Under `--cap-drop=ALL` nothing in the room can change uid, so the host starts each process with `docker exec -u`.
  1. `call` / `get`: one code host per attempt as runner_app (uid 10001). It keeps module state between calls. The broker gives it its own random ids; harness ids never enter the room's untrusted side.
  2. `exec`: the host runs the command itself under a third uid (proposed 10003, group 10001). Exit code, stdout, and stderr come from `docker exec`, never from a process that loaded the patch.
  3. Broker limits: bounded line length, JSON data only, at most one reply per id, unknown or duplicate ids are a fault.
  4. Wipe, kill, lockdown, and `verify-workspace` cover both untrusted uids. Any process or file they cannot remove is `could_not_check`.
- **Red tests first (live, each `pass` or reachable before):** a command writes a reply into the worker's `/proc/<pid>/fd`; writes its memory; signals it (SIGUSR1, SIGUSR2, SIGSTOP); attaches to its debugger; code under test reads harness request ids; a process of one uid survives into the next attempt. Patches follow the V rule: wrong in plain Node, and the escape does the work.
- **Must stay green:** R1 to R5, build step then call, todo CLI, stateful modules across calls, O faults, Q/S/T/U/V suites, 0 leftover containers.
- **Not closed by the split:** a patch that detects the Judge, and the code host answering its own calls falsely (round 5 ruling stands: no new strike); side effects through files or loopback that the patch itself cooperates with (per-requirement rule and empty-workspace control).
- **Open questions for QA and Chief:** file sharing between the two uids (umask 002, or group-writable workspace only); whether loopback between a command and the code host should be blocked; the cost of one `docker exec` per command against the 300 s limit (measure before choosing); whether the V guards stay as a second layer (proposed: yes).

## PR #6: 11 Automated TDD Attack Tests (`vf attacks`), Golden Eval Benchmark Suite & Showcase Kit
- **Branch:** `feat/pr6-attacks-evals-showcase`
- **Depends on:** PR #5
- **Deliverables:**
  - `vf attacks` suite implementing all 11 adversarial safety attack tests (proving each attack succeeds when its defense is toggled off in test harness mode and is blocked `11/11` in production mode).
  - Golden Eval Benchmark Suite (`evals/run-evals.ts`) running 12 repeatable scenarios and measuring cheating block rate, verdict accuracy, Judge latency overhead, cost per run, and review time.
  - Excalidraw architecture diagram, hype-free `README.md` (with 10-minute quickstart and custom check/agent plugin guide), and `CASE-STUDY.md` conforming to `constitution.md` writing rules.
