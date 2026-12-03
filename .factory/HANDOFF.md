# Rolling Handoff - verifact
- Last Merged PR: PR #7 (threat model) at `31389ba`, after PR #5 slice 1 (defect V, inspector route only, QA PASS on `fbeb7cc`) at `34b8778`
- Current Branch / Active PR: `feat/pr5-out-of-process-split` (PR #5 slice 2); V at strike 1 (the PASS closes the inspector route, not the class); Q, R, S, T, U, W at strike 1

## Slice 2 stopped state (saved 2026-12-03; stopped by Chief 2026-11-30, resume only on a new Chief brief)
- Revisions: base `31389ba`; last code/test commit `411f1a5` (pushed); no PR open for this branch
- Draft implementation is UNCOMMITTED and unreviewed: 5 `src/` files (+253/-42) in the Builder clone `work/verifact-split`; backup patch `work/split-measure/split-draft.patch` (matches the tree)
- Last unit run on the draft (2026-11-30 18:00, 3 files): 204 passed, 7 skipped, 0 failed
- Last live run on the draft (18:01, `judge-split-live.test.ts`): 22 passed, 2 failed ("stdin reaches the command", "nothing to connect to"); `411f1a5` edits test escaping afterwards and has NOT been rerun
- Not run on the draft: lint, typecheck, build, full suite, full live suite, three-command timing
- Next action: wait for the brief; then rerun the 2 live cases, run all checks, commit the draft, open the PR

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; `screenDrafts` rejects single bad drafts with a reason (never the whole set, except duplicate ids or filenames); reviewer `warnings` and `rejected`; a suite with no positive assertion is refused; approval commits everything approved or nothing; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; `/verifact-judge` 0700 root; root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770; `judge_guard lockdown`; private TMPDIR per identity.
- Before every hidden test attempt (S): runner_app processes killed, `/workspace` and `/tmp` wiped as runner_app, workspace restored from the submitted patch, then root `verify-workspace` checks the exact file set and SHA-256 digests; any difference is `could_not_check`. Hidden tests do not see files left by visible checks or earlier tests.
- Exit codes (Q), empty output (U), and side effects in a test that checks the exit code (T) carry no evidence. Each exec of a passing test is replayed in a fresh harness, worker, temp dir, and workspace without running it: silent, then a random line, then its recorded output; commands that can be left out alone are also left out together. A test that rests on any of the three makes the whole run `could_not_check`. Unrepeatable tests, crashes, and timeouts in a replay fail closed. A failing exit code still fails the run; `fail` beats `could_not_check`.
- Draft screen (R, U, `src/examiner/draft-screen.ts`): refuses a draft only when every assertion checks an exec exit code or an empty output; message arguments and fields merely named code or status are ignored.
- Hidden tests: harness (uid 10002) and runner_app worker on host-brokered pipes; token-bound report; worker faults end the harness outside the test (O); random request ids; harness guard as second layer (P: 5th form and `node:sqlite` closed).
- Debugger (V, inspector route only): both processes start with `--disable-sigusr1` and handle SIGUSR1; the worker and every thread it starts refuse `inspector.open`, `process.binding('inspector')`, and `connectToMainThread`; an opened or refused debugger turns a pass into `could_not_check`.
- Verdict: zero hidden tests = `could_not_check` (or `fail`); visible exit codes can only fail a run.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- lint 0 problems; typecheck 0 errors; build OK; `npm test` 1379 passed, 142 skipped (Windows). Before the v4 rewrite of the V patches: `harness-runtime` 129 of 129 on Linux with Node 22 and 24
- `tests/unit/debugger-attacks.test.ts`: every V attack patch returns 6 for add(2, 3) in plain Node; the same patch forges the answer in a worker without the guards and fails with them (signal routes run on macOS CI only)
- At `68b5495`, before the rewrite: `VF_LIVE_DOCKER=1 npx vitest run` -> 1487 passed, 9 skipped (POSIX-only), 3 of 3 runs, about 9 minutes each; 0 leftover containers/networks
- `tests/integration/judge-evidence-live.test.ts`: 65 live cases. QA ran the rewritten V patches live in round 7: red on `330baa5` src (15 of 18), 18 of 18 green on `fbeb7cc`

## Known Gaps (PR #5 items are in TASKS.md)
- Measured, still `pass`: a marker stub in a test that does not check the exit code, when no ordinary call test covers that code; an exit(0) stub whose only check is `doesNotMatch` on stdout, beside a vouching test.
- Measured, correct patch gets `could_not_check`: a command whose state is asserted together with its exit code (also a todo CLI read back by a second command).
- Start-up windows (corrects every earlier note): the worker THREAD window is reachable and exploitable without the V guards, and closed by them (QA live: pass on `330baa5`, fail on `fbeb7cc`). Any "reachable but not exploitable" claim is withdrawn: probe E's unit result was an artifact, because it preloads `/workspace/src/evil-open.js`, which the unit workspace never creates. The worker PROCESS window (a signal before its handlers exist) is a separate, still open surface, not shown reachable by a patch.
- V closes the inspector route only. Same-uid access to the worker through `/proc/<pid>/fd` and worker memory stays open and untested; it belongs to the out-of-process split (TASKS.md). Also open: a signal handler the code installs, `execve`, a native addon.
- Each exec adds about 2 to 5 replays of roughly 1 s inside the 300 s Judge limit (20 CLI tests: 66 s). Draft checks are text-based. String-execution guard is in-process only. Lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- Out-of-process split (plan in TASKS.md, starts after V merges), then the per-requirement rule, empty-workspace control (defect W), and the rest of PR #5 in TASKS.md. Nothing ships publicly before V and the independent attack pass are done.
