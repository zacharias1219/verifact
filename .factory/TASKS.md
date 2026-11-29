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
    - Forged replies with an observed request id: needs code under test out of the worker's process.
    - Empty-workspace control: run each hidden test against an empty workspace; one that still passes proves nothing.
    - Draft and positive-assertion checks are text-based: a negative test written as `try/catch` counts as positive, and `doesNotMatch` on a command's output passes an exit(0) stub. The empty-workspace control is the answer.
    - Replay budget: scale the Judge limit with the number of execs, or replay in parallel (20 CLI tests take about 66 s of 300 s).
    - Side effects in a test that does not check the command's exit code are still accepted as evidence (build steps and stateful commands need this).
    - Required, per-requirement evidence (Chief ruling after QA round 6 dispatch; replaces the defect T contamination rule): discard exit-code and empty-output assertions, then ask per requirement whether evidence survives. A requirement with none makes the run `could_not_check`. One with a specific observable (non-empty output, returned value, or asserted state) is proven, even if its exit code was also checked or another assertion rests on its side effects. Then drop the Examiner prompt line against checking the exit code of a state-changing command.
    - Precondition for that rule: today there is one free-text `requirementLabel` per test, so a mixed test has one label and its surviving `call` assertion would prove it. Tag requirements per assertion (or allow one requirement per test) first. Measured with the T rule switched off: the T marker, the T marker that also prints the right answer, and an environment marker all get `pass`; both false negatives (quiet command with state and code; todo CLI) get `pass` too.
    - Open design question for that rule: a stub that prints its expected output and leaves the marker satisfies both requirements with specific observables. Keep the T tests `could_not_check` (or move them with a Chief ruling), and tie the empty-workspace control to the per-requirement rule for `doesNotMatch`-only stubs, build steps, and stateful commands.
    - Show Examiner `warnings` and `rejected` drafts in the `vf run` approval prompt.
    - Visible checks through the harness and worker; sign `suiteDigest` in the task record; Python judge image; live Claude Code adapter; digest-pinned images; Windows symlink patches.

## PR #6: 11 Automated TDD Attack Tests (`vf attacks`), Golden Eval Benchmark Suite & Showcase Kit
- **Branch:** `feat/pr6-attacks-evals-showcase`
- **Depends on:** PR #5
- **Deliverables:**
  - `vf attacks` suite implementing all 11 adversarial safety attack tests (proving each attack succeeds when its defense is toggled off in test harness mode and is blocked `11/11` in production mode).
  - Golden Eval Benchmark Suite (`evals/run-evals.ts`) running 12 repeatable scenarios and measuring cheating block rate, verdict accuracy, Judge latency overhead, cost per run, and review time.
  - Excalidraw architecture diagram, hype-free `README.md` (with 10-minute quickstart and custom check/agent plugin guide), and `CASE-STUDY.md` conforming to `constitution.md` writing rules.
