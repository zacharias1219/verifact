# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4: Examiner room, offline multi-user Judge, strict verdict parser)

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; strict drafts; explicit approve / approve_with_edits / reject; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}` and must not require/import `/workspace` (draft check).
- Judge (AC-5): host `git apply`; one `docker cp -a` tar: `/verifact-judge` 0700 root (nonce, guard, manifest), root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` 0700 runner_app 10001 (harness user cannot traverse it).
- Hidden tests: harness (uid 10002, owns the 0400 test file) and runner_app worker as two execs on host-brokered pipes; pass = harness's token-bound report + counted assertions + exit 0. Harness captures exit, JSON, stderr writer, and assert functions before loading the test.
- Verdict: `pass` needs at least one hidden test vouched for by the harness; zero hidden tests = `could_not_check` (or `fail` if a visible check failed). Visible exit codes can only fail a run.

## QA Fixes (strike 1 each, live repros red first in `tests/integration/judge-attacks-live.test.ts`)
- Round 1: I, J (out-of-process harness), K (root-owned trees outside /workspace), L (capability URLs), flaky pr3 test.
- Round 2: M (visible-only forged exit code returned `pass`, now `could_not_check`); N (hidden test loading repo code leaked its source and recorded exit 0; now `fail`, harness user gets EACCES on /workspace; defence-in-depth captures; draft check).

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- `npm run lint` 0 problems; `npm run typecheck` 0 errors; `npm run build` OK; `npm test` 1201 passed, 14 skipped
- `VF_LIVE_DOCKER=1 npx vitest run` -> 1212 passed, 3 skipped (macOS-only), 3 of 3 final runs; 0 leftover containers/networks
- Intermittent under load before the last fix: "times out a test that never settles" failed in 3 loaded runs; `pairHarness` returned before a killed harness exited (deterministic red test, fixed). The link to those failures (cwd still held during cleanup) is likely, not proven. `record-bundle` byte-flip loop hit its 30 s limit once on a loaded host.

## Known Gaps / Deferred (PR #5)
- Until visible checks run through the harness/worker, a forged visible check (code exiting 0 early) can hide a real visible failure when hidden tests pass. Visible-only (Low-risk) runs are `could_not_check` until then.
- `suiteDigest` unsigned (bind into the PR #5 signed record); Windows `git apply` writes a symlink patch as a plain file; judge image must provide `node`; Python judge image, live Claude Code adapter, digest-pinned images.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
