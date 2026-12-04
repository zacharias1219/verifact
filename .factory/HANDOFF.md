# Rolling Handoff - verifact
- Last Merged PR: PR #8 (out-of-process split) squash-merged into `main` at `80eedb9` (2026-12-04, QA PASS on `240db8c`).
- Current Branch / Active PR: `feat/pr5-evidence-empty-workspace` off `80eedb9`, PR #9 (PR #5 slice 3, pilot PR 2 of 2). Not merged.
- QA on `d65c5f8`: not PASS, defect Y (strike 1, Medium). Fixed; QA recheck owed.
- Verified revision (`src` and tests): `2b43f7d`. Later commits on the branch change `.factory/` only. CI result for the head is on the PR checks.

## Changed (slice 3)
- Defect W: each passing hidden test also runs against an empty workspace; a pass or an unfinished run there is `could_not_check`.
- One requirement per hidden test (Examiner prompt, `draft-screen.ts`). The side-effect rule (T) applies only to tests that also call or get.
- A command-only test that passes without each of its commands is `could_not_check`.
- `JudgeOutcome.replays` and the evidence reason record timeout, fault, or not repeated, with elapsed ms and limit.
- Defect Y: a replay with a command timeout, failed start, no exit code (killed or over the output limit), or exit 129 to 192 is unfinished (`could_not_check`). Exit 125 to 127 of a started command stays an answer. A rejected driver call is now recorded as a fault.

## Checks on `2b43f7d` (Windows 11, Node 25.9.0, Docker 29.9.3)
- Lint, typecheck, build clean. Unit 1474 passed / 198 skipped.
- Full live: 1654 passed / 0 failed / 18 skipped (727 s); 0 leftover containers and networks.
- QA holdout file `qa-holdout-pr9.live.test.ts`, run from a temporary copy: 34 / 34 (31 / 34 on `d65c5f8`).
- Defect Y red on `d65c5f8` `src`: 9 new unit and 6 new live cases returned `pass`; no-fault and build-then-run controls green in the same runs. Timeout, signal kill and output overflow also reproduced live without injection.
- Reproduce: `VF_LIVE_DOCKER=1 npx vitest run tests/integration/judge-evidence-live.test.ts -t Y`.
- Not run: full live on Node 22 or off Windows.

## Cost (20 CLI tests, one run each, `bd14740` vs `80eedb9`, not re-measured after Y; limit 300 s, trigger 250 s)
- 1 command: 151.5 vs 127.9 s. 3 commands: 222.2 vs 241.3 s. 3 commands plus setup `call`: 261.9 vs 240.9 s.
- Chief ruling: track replay scaling or parallel replay separately.

## Accepted and Open Limits (`SPEC.md` section 8, limit 10)
- Chief ruling: a command effect read through `call`/`get` beside its checked exit code stays `could_not_check`.
- A correct test where leaving one command out makes another hang, die by a signal, or overflow is `could_not_check`.
- The empty-workspace run still counts exit 129 to 192 as an answer (not covered by the Y ruling; Chief decision if wanted).
- A marker passed between commands passes; a vacuous command assertion beside an unasserted call passes; any output an empty workspace cannot produce counts.
- Earlier limits stand: self-lying code host, same-attempt leftovers, loopback (V guards required), `execve`, native add-ons.

## Follow-Ups (separate, non-blocking)
- Pin `core.autocrlf=false` / `core.eol=lf` on the Judge's `git apply` (`.factory/TASKS.md`).
- `pr1-holdout` byte-flip 30 s timeout under heavy load.

## Next
- Adversarial QA & Reviewer rechecks the PR head. Then PR #5 controller loop (`.factory/TASKS.md`).
