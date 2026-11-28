# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4: Examiner room, offline multi-user Judge, strict verdict parser); defect N at strike 2 of 3, fix awaiting QA

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; strict drafts; explicit approve / approve_with_edits / reject; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; one `docker cp -a` tar: `/verifact-judge` 0700 root (nonce, guard, manifest); root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770 (runner_app's only writable roots, which it cannot chmod, rename, or replace and the harness user cannot enter).
- `judge_guard lockdown` (root, before any check): removes world-write everywhere else (`/var/tmp`, `/dev/shm`, `/dev/mqueue` in node:22-alpine) and fails closed on any other runner_app-writable path. Private TMPDIR per identity: `/tmp` (worker), `/verifact-harness/<rand>/tmp` (harness, per test).
- Hidden tests: harness (uid 10002) and runner_app worker as two execs on host-brokered pipes; pass = harness's token-bound report + counted assertions + exit 0, written straight to fd 2 and ended through `reallyExit`.
- Harness module guard (second layer): only Node builtins that do not execute code, the test's own file, and `/verifact-runtime`; no eval, Function constructors, `vm`, `module`, `child_process`, `worker_threads`, `inspector`, `repl`, `_compile`, `dlopen`. A refusal fails the test even if swallowed. Hidden tests cannot use npm packages in the harness.
- Verdict: `pass` needs at least one hidden test vouched for by the harness; zero hidden tests = `could_not_check` (or `fail`). Visible exit codes can only fail a run.

## QA Fixes (live repros red first: `tests/integration/judge-attacks-live.test.ts`, `judge-isolation-live.test.ts`)
- Round 1: I, J, K, L. Round 2: M, N (strike 1). Round 3: N strike 2, 29 live cases (3 chmod orderings, 7 /workspace variants, planted modules, links, 4 loaders, 5 string-execution routes); 26 red before the fix, the control and 2 rename cases were already correct.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- lint 0 problems; typecheck 0 errors; build OK; `npm test` 1226 passed, 43 skipped
- `VF_LIVE_DOCKER=1 npx vitest run` -> 1266 passed, 3 skipped (macOS-only), 3 of 3 runs; 0 leftover containers/networks

## Known Gaps / Deferred (PR #5)
- Until visible checks run through the harness/worker, a forged visible check can hide a real visible failure when hidden tests pass; visible-only (Low-risk) runs are `could_not_check` (Chief decision).
- String-execution routes are stopped in process only, not by the OS. Lockdown verified on node:22-alpine only. Cause of the earlier "never settles" flake unproven.
- `suiteDigest` unsigned; Windows symlink patch as plain file; Python judge image, live Claude Code adapter, digest-pinned images.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
