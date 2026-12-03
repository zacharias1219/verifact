# Rolling Handoff - verifact
- Last Merged PR: PR #7 (threat model) at `31389ba`, after PR #5 slice 1 (defect V, inspector route only, QA PASS on `fbeb7cc`) at `34b8778`
- Current Branch / Active PR: `feat/pr5-out-of-process-split` (PR #5 slice 2), PR #8 open for QA recheck, not merged; V, Q, R, S, T, U, W at strike 1

## Slice 2 state (Builder, 2026-12-03, after QA rejected `6c897c2`: one flaky unit cleanup check, strike 1, no product defect)
- Tested revision `ec4de10` (`src` unchanged from `1adf381`); later commits change `.factory/` only. Windows 11, host Node 25.9.0, Docker Desktop 29.9.3, rooms `node:22-alpine`
- lint 0; typecheck 0; build OK; `npm test` 1428 passed, 169 skipped on host Node 25.9.0 and 22.23.5; clean full live: 1579 passed, 0 failed, 18 skipped, 952 s (laptop on battery, under 1 GB free); 0 leftover containers
- New live tests in `judge-split-live`, red on `31389ba` source: a command is refused the code host (signal, fds, request and reply pipes, env, cwd; same-run control); `mkdtemp` private both ways
- `T marker by file mode` and `T a signal to the worker` now expect `fail` (red on `31389ba`). Five `V parent id 0` cases and their control relabeled: they never reach the code host
- V guards stay required: they close the loopback debugger route, the split does not (QA measured with guards removed). Limits are in `SPEC.md` section 8
- Unproven (Chief ruling): code host memory and survival into the next attempt, both already refused or cleaned on `31389ba`. Approved: forged reply from inside the code host
- Cost, 20 CLI tests, one run each (`09f249a`, same `src` for the split): 1 command 81.6 s, 3 commands 224.8 s; QA on `1adf381`: 77 s and 200 s. Limit 300 s, rescale trigger 250 s
- Unit cleanup (`debugger-attacks.test.ts`): run directories are removed with a retry of 500 ms at most on `EPERM` (Node 24, 25) and `EBUSY` (Node 22; CI at `23620bf` failed on it). Full live plus 40 copies of the check: 1678 passed, 0 failed; 2 copies met a refusal (6 and 10 ms) and passed
- Without the process wait the check fails 10/10 on the refused removal, and 10/10 on the still-running process when the removal is taken out, on Node 22 and 25. Which process holds a directory for that moment is unconfirmed
- ONE LIVE FAILURE, unexplained: first clean full live run on `ec4de10`, 1578 passed, 1 failed: `control: CLI tests that check output ...`, a correct patch got `could_not_check` (a replay did not finish). Not seen in 40 recorded copies under full load or the 2 later full runs
- Not done: cost on a loaded machine; full live runs on host Node 22 or off Windows
- Next action: CI on the pushed head, then QA rechecks it; Chief rules on the unexplained live failure and merges; Builder resets its chat after the verdict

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
- Each exec adds about 2 to 5 replays inside the 300 s Judge limit. The verdict does not record why a replay did not finish. Draft checks are text-based. Lockdown verified on node:22-alpine only; "never settles" flake cause unproven.

## Next Slice
- Per-requirement rule, empty-workspace control (defect W), and the rest of PR #5 in TASKS.md. Nothing ships publicly before V and the independent attack pass are done.
