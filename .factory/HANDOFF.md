# Rolling Handoff - verifact
- Last Merged PR: PR #7 (threat model) at `31389ba`, after PR #5 slice 1 (defect V, inspector route only, QA PASS on `fbeb7cc`) at `34b8778`
- Current Branch / Active PR: `feat/pr5-out-of-process-split` (PR #5 slice 2), PR #8 open for independent QA, not merged; V, Q, R, S, T, U, W at strike 1

## Slice 2 state (Builder, 2026-12-03)
- Tested revision `09f249a` (code `55dc297`); later commits are docs only. Windows 11, host Node 25.9.0, Docker Desktop 29.9.3, rooms `node:22-alpine`
- lint 0; typecheck 0; build OK; `npm test` 1425 passed, 167 skipped; CI at `7103bb6`: macOS and Windows, Node 22 and 24, all passed
- `VF_LIVE_DOCKER=1 npx vitest run`: 1572 passed, 18 skipped, 2 FAILED, 498 s; 0 leftover containers. `judge-split-live` 24/24 (on base src: 5 red, 19 green)
- RED, files unchanged, for QA and Chief: `T marker by file mode`, `T a signal to the worker` (now `fail`, expected `could_not_check`)
- Cost, 20 CLI tests, one run each: 1 command 81.6 s (base 73.8 s); 3 commands 224.8 s, 210.1 s on the uncommitted draft (base 167.9 s). Limit 300 s; 250 s rescale trigger not reached
- Green but no longer reaching the code host, and the changed V unit runner: list in `TASKS.md`, PR #5 slice 2
- Not done: independent escape cases (QA); a guards-removed live run of the V cases on the split; cost on a loaded machine
- Next action: QA judges the PR head; Chief rules on the 2 red cases; Builder resets its chat after the verdict

## Delivered in PR #4
- Examiner (AC-4): pre-copy-gated snapshot + task only; mock and Claude Code adapters; `screenDrafts` rejects single bad drafts with a reason (never the whole set, except duplicate ids or filenames); reviewer `warnings` and `rejected`; a suite with no positive assertion is refused; approval commits everything approved or nothing; write-once tamper-checked suite v2. Hidden tests are harness modules `module.exports = async ({ call, get, exec, assert }) => {...}`.
- Judge (AC-5): host `git apply`; `/verifact-judge` 0700 root; root-owned `/verifact-runtime`, `/verifact-checks`, `/node_modules`, `/vf-python`; `/verifact-harness` 0711 root; `/workspace` and `/tmp` root:10001 0770; `judge_guard lockdown`; private TMPDIR per identity.
- Before every hidden test attempt (S): the processes of both untrusted uids killed, `/workspace` and `/tmp` wiped as each, workspace restored from the submitted patch, then root `verify-workspace` checks the exact file set and SHA-256 digests; any difference is `could_not_check`. Hidden tests do not see files left by visible checks or earlier tests.
- Exit codes (Q), empty output (U), and side effects in a test that checks the exit code (T) carry no evidence. Each exec of a passing test is replayed in a fresh harness, worker, temp dir, and workspace without running it: silent, then a random line, then its recorded output; commands that can be left out alone are also left out together. A test that rests on any of the three makes the whole run `could_not_check`. Unrepeatable tests, crashes, and timeouts in a replay fail closed. A failing exit code still fails the run; `fail` beats `could_not_check`.
- Draft screen (R, U, `src/examiner/draft-screen.ts`): refuses a draft only when every assertion checks an exec exit code or an empty output; message arguments and fields merely named code or status are ignored.
- Hidden tests (slice 2): harness (10002), code host (10001) and one `docker exec` per command (10003:10001) behind a host broker; token-bound report; worker faults end the harness outside the test (O); random request ids; harness guard as second layer (P: 5th form and `node:sqlite` closed).
- Debugger (V, inspector route only): both processes start with `--disable-sigusr1` and handle SIGUSR1; the worker and every thread it starts refuse `inspector.open`, `process.binding('inspector')`, and `connectToMainThread`; an opened or refused debugger turns a pass into `could_not_check`.
- Verdict: zero hidden tests = `could_not_check` (or `fail`); visible exit codes can only fail a run.

## Known Gaps (PR #5 items are in TASKS.md)
- Measured, still `pass`: a marker stub in a test that does not check the exit code, when no ordinary call test covers that code; an exit(0) stub whose only check is `doesNotMatch` on stdout, beside a vouching test.
- Measured, correct patch gets `could_not_check`: a command whose state is asserted together with its exit code (also a todo CLI read back by a second command).
- Not closed by the split: judge detection; the code host answering its own calls falsely; leftovers of one command during the same attempt; loopback between untrusted processes (code reading, unmeasured). Limits are in `SPEC.md` section 8.
- Start-up windows: the worker THREAD window is exploitable without the V guards and closed by them (QA live). The worker PROCESS window is still open, not shown reachable by a patch. `execve`, native addons and self-driving code stay open.
- Each exec adds about 2 to 5 replays inside the 300 s Judge limit. Draft checks are text-based. Lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- Per-requirement rule, empty-workspace control (defect W), and the rest of PR #5 in TASKS.md. Nothing ships publicly before V and the independent attack pass are done.
