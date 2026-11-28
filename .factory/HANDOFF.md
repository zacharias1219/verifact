# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4: Examiner room, offline multi-user Judge, strict verdict parser)

## Delivered in PR #4
- Examiner (AC-4): `draftHiddenTests` needs a pre-copy gate `ok` snapshot; examiner room sees only `/workspace` (snapshot) and `/verifact-task/task.md`; `MockExaminerAdapter` and `ClaudeCodeExaminerAdapter` (unverified live); room destroyed, token revoked in `finally`. Approval gate: explicit approve / approve_with_edits / reject, write-once `hidden-tests/<task-id>/` suite (v2: expectedCount, per-file SHA-256, suiteDigest), tamper-checked load.
- Hidden tests are harness modules: `module.exports = async ({ call, get, exec, assert }) => {...}` (`.js`/`.cjs`, no `command`).
- Judge (AC-5): host `git apply` (fail = could_not_check, no room). One `docker cp -a` tar: `/verifact-judge` 0700 root (nonce, guard, manifest), `/verifact-runtime` root (worker.js, harness.js), `/verifact-harness` 0711 root, `/verifact-checks` root (host checks), `/workspace` runner_app 10001. Prepared deps at root-owned `/node_modules` and `/vf-python`.
- Visible checks: `docker exec -u 10001` in /workspace, exit code. Hidden tests: per test, host streams the file into a fresh `/verifact-harness/<rand>/` (0700, file 0400, uid 10002); harness (uid 10002) and worker (runner_app) run as two execs joined by host-brokered pipes; the harness reports `VF-HARNESS-RESULT <token> {...}` on its own stderr with a per-test token sent only to its stdin. Pass needs that report, >0 counted assertions, no failure, harness exit 0; worker exit codes can only fail. Both uids' processes killed after every test; guard (root) records and writes the nonce-bound verdict.json 0600.
- Verdict parser (strict, nonce, counts) and retry redactor (label + category only) unchanged in contract.

## QA Strike 1 Fixes (I, J, K, L)
- I/J: `src/judge/harness-runtime.ts` (worker, harness, `pairHarness`); red live repros in `tests/integration/judge-attacks-live.test.ts` returned `pass` before the fix, now `fail`; host-level repros in `tests/unit/harness-runtime.test.ts`.
- K: checks and deps moved out of /workspace; live rename/replace attack on `/verifact-checks` and `/node_modules` now fails closed.
- L: plain-URL exemption applies only when no host label or path piece is secret-like (Slack, Discord, Telegram webhooks flagged again; public URLs still exempt).
- Flaky `tests/unit/pr3-defects.test.ts`: random values now use distinct characters plus a digit (20/20 repeat runs pass).

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-29)
- `npm run lint` 0 problems; `npm run typecheck` 0 errors; `npm run build` OK
- `npm test` -> 28 files passed, 4 skipped; 1194 passed, 11 skipped (3 macOS-only, 8 opt-in live)
- `VF_LIVE_DOCKER=1 npx vitest run` -> 32 files; 1202 passed, 3 skipped (macOS-only); 0 leftover containers/networks

## Known Gaps / Deferred (for QA and PR #5)
- Visible checks are exit-code checks: code they load can exit early; requirement authority is the hidden harness. Harness-mode visible checks are a PR #5 option.
- `suiteDigest` is a hash, not a signature: bind it into the PR #5 signed task record.
- Windows `git apply` writes a symlink patch as a plain file (harmless; macOS/Linux refuse it).
- Judge image must provide `node`; Python-capable image, live Claude Code adapter, digest-pinned images: PR #5.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
