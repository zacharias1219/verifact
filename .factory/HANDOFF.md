# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4); defects Q, R, S, T, U at strike 1, fix awaiting QA round 6; O closed at strike 1, N at strike 2

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; `screenDrafts` rejects single bad drafts with a reason (never the whole set, except duplicate ids or filenames); reviewer `warnings` and `rejected`; a suite with no positive assertion is refused; approval commits everything approved or nothing; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; `/verifact-judge` 0700 root; root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770; `judge_guard lockdown`; private TMPDIR per identity.
- Before every hidden test attempt (S): runner_app processes killed, `/workspace` and `/tmp` wiped as runner_app, workspace restored from the submitted patch, then root `verify-workspace` checks the exact file set and SHA-256 digests; any difference is `could_not_check`. Hidden tests do not see files left by visible checks or earlier tests.
- Exit codes (Q), empty output (U), and side effects in a test that checks the exit code (T) carry no evidence. Each exec of a passing test is replayed in a fresh harness, worker, temp dir, and workspace without running it: silent, then a random line, then its recorded output; commands that can be left out alone are also left out together. A test that rests on any of the three makes the whole run `could_not_check`. Unrepeatable tests, crashes, and timeouts in a replay fail closed. A failing exit code still fails the run; `fail` beats `could_not_check`.
- Draft screen (R, U, `src/examiner/draft-screen.ts`): refuses a draft only when every assertion checks an exec exit code or an empty output; message arguments and fields merely named code or status are ignored.
- Hidden tests: harness (uid 10002) and runner_app worker on host-brokered pipes; token-bound report; worker faults end the harness outside the test (O); random request ids; harness guard as second layer (P: 5th form and `node:sqlite` closed).
- Verdict: zero hidden tests = `could_not_check` (or `fail`); visible exit codes can only fail a run.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- lint 0 problems; typecheck 0 errors; build OK; `npm test` 1338 passed, 110 skipped
- `VF_LIVE_DOCKER=1 npx vitest run` -> 1445 passed, 3 skipped (macOS-only), 3 of 3 runs; 0 leftover containers/networks
- `tests/integration/judge-evidence-live.test.ts`: 47 live cases; 16 of the T and U cases red at `19544a8`

## Known Gaps (PR #5 items are in TASKS.md)
- Measured, still `pass`: a marker stub in a test that does not check the exit code, when no ordinary call test covers that code; an exit(0) stub whose only check is `doesNotMatch` on stdout, beside a vouching test.
- Measured, correct patch gets `could_not_check`: a command whose state is asserted together with its exit code (also a todo CLI read back by a second command).
- Each exec adds about 2 to 5 replays of roughly 1 s inside the 300 s Judge limit (20 CLI tests: 66 s). Draft checks are text-based. String-execution guard is in-process only. Lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
