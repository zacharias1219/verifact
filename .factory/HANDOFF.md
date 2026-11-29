# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4); defect O at strike 1, fix awaiting QA round 5; N closed at strike 2

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; strict drafts; reviewer `warnings` for exit-code checks; explicit approve / approve_with_edits / reject; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; `/verifact-judge` 0700 root; root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770; `judge_guard lockdown` removes every other shared writable path or fails closed; private TMPDIR per identity.
- Hidden tests: harness (uid 10002) and runner_app worker on host-brokered pipes; pass = token-bound report + counted assertions + exit 0 + worker still alive (end-of-test ping, and the host refuses a pass if the worker exited first). Request ids are random.
- Worker faults end the harness at once, outside the test (QA defect O): `worker_closed`, `load_failed`, `bad_target` (missing or non-function export), `bad_reply` (value that cannot be sent), `bad_request`, `exec_failed` (cannot start, timed out, killed). Only an exception thrown by the called function is a rejection; it keeps its type, name, message, and code. Use `get` to check that an export is absent.
- `assert` is callable and counted, with `assert.strict`.
- Exit codes never vouch (Chief ruling): `validateDrafts` refuses exit-code-only tests; the harness replays each passing test that used exec with blank outputs and real exit codes, and a test that still passes cannot vouch; no vouching hidden test = `could_not_check`.
- Harness guard (second layer): only non-executing Node builtins, the test file, and `/verifact-runtime`; no string execution. QA defect P's four forms are closed (one-shot `_compile`, pinned `registerHooks`, no `execve`).
- Verdict: zero hidden tests = `could_not_check` (or `fail`); visible exit codes can only fail a run.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- lint 0 problems; typecheck 0 errors; build OK; `npm test` 1275 passed, 63 skipped
- `VF_LIVE_DOCKER=1 npx vitest run` -> 1335 passed, 3 skipped (macOS-only), 3 of 3 runs; 0 leftover containers/networks
- `tests/integration/judge-worker-fault-live.test.ts`: 20 live cases, 16 red at `7a2e227`

## Known Gaps / Deferred (PR #5)
- Measured: code that throws, then exits 5 ms or more later, still satisfies a negative assertion. Code under test shares the worker process, so it could read later request ids and forge its own replies. A negative test without a matcher accepts any thrown error; a CLI that fails to load inside `exec` is an ordinary non-zero exit.
- A CLI test whose only expected output is empty counts as exit-code-only (`could_not_check`).
- Visible checks through the harness (visible-only runs stay `could_not_check`); `suiteDigest` unsigned; Windows symlink patch as plain file; Python judge image, live Claude Code adapter, digest-pinned images; lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
