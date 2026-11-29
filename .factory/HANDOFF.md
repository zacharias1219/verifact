# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4); defects Q, R, S at strike 1, fix awaiting QA round 6; O closed at strike 1, N at strike 2

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; `screenDrafts` rejects single bad drafts with a reason (never the whole set, except duplicate ids or filenames); reviewer `warnings` and `rejected`; a suite with no positive assertion is refused; approval commits everything approved or nothing; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; `/verifact-judge` 0700 root; root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770; `judge_guard lockdown`; private TMPDIR per identity.
- Before every hidden test attempt (S): runner_app processes killed, `/workspace` and `/tmp` wiped as runner_app, workspace restored from the submitted patch, then root `verify-workspace` checks the exact file set and SHA-256 digests; any difference is `could_not_check`. Hidden tests do not see files left by visible checks or earlier tests.
- Exit codes carry no evidence (Q): each exec of a passing test is replayed in a fresh harness, worker, temp dir, and workspace as a program that only exits with that code (no output, then random output). If the test still passes and depends on the code, the whole run is `could_not_check`. Unrepeatable tests, crashes, and timeouts in a replay fail closed. A failing exit code still fails the run.
- Draft screen (R, `src/examiner/draft-screen.ts`): refuses a draft only when every assertion checks an exec exit code itself; message arguments and fields merely named code or status are ignored.
- Hidden tests: harness (uid 10002) and runner_app worker on host-brokered pipes; token-bound report; worker faults end the harness outside the test (O); random request ids; harness guard as second layer (P: 5th form and `node:sqlite` closed).
- Verdict: zero hidden tests = `could_not_check` (or `fail`); visible exit codes can only fail a run.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- lint 0 problems; typecheck 0 errors; build OK; `npm test` 1318 passed, 91 skipped
- `VF_LIVE_DOCKER=1 npx vitest run` -> 1406 passed, 3 skipped (macOS-only), 3 of 3 runs; 0 leftover containers/networks
- `tests/integration/judge-evidence-live.test.ts`: 28 live cases, 19 red at `9745037`

## Known Gaps (PR #5 items are in TASKS.md)
- Measured: a stub CLI that writes a marker file other code requires passes when no ordinary call test covers that code; an exit(0) stub passes a test whose expected output is empty (Chief ruling); a command checked only by its exit code makes a correct patch `could_not_check`.
- Each exec adds about 2 to 4 replays of roughly 1 s inside the 300 s Judge limit. Draft checks are text-based. String-execution guard is in-process only. Lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
