# Rolling Handoff - verifact
- Last Merged PR: PR #8 (out-of-process split) squash-merged into `main` at `80eedb9` (2026-12-04, QA PASS on `240db8c`).
- Current Branch: `feat/pr5-evidence-empty-workspace` off `80eedb9` (PR #5 slice 3, pilot PR 2 of 2). Built, independent QA owed. Not merged.
- Active PR: #9. CI result for the head is on the PR checks. First run (`df166c4`): Windows Node 22/24 passed, both macOS jobs never got a GitHub runner.
- Verified revision (`src` and tests): `35426e1`. Later commits on the branch change `.factory/` only.

## Changed
- Defect W (strike 1): each passing hidden test also runs against an empty workspace; a pass or an unfinished run there is `could_not_check`.
- One requirement per hidden test (Examiner prompt, `draft-screen.ts`). The side-effect rule (T) applies only to tests that also call or get; command-only tests pass state between commands.
- A command-only test that passes without each of its commands is `could_not_check`.
- `JudgeOutcome.replays` and the evidence reason record timeout, fault, or not repeated, with elapsed ms and limit.
- Existing tests changed: mixed drafts run unscreened, one R3 variant split, four split-live passes gained a repository assertion, unit expectations updated.

## Checks on `35426e1` (Windows 11, Node 25.9.0, Docker 29.9.3)
- Lint, typecheck, build clean. Unit 1461 passed / 190 skipped.
- Full live: 1633 passed / 0 failed / 18 skipped (846 s); 0 leftover containers and networks.
- Red on `80eedb9` `src` with this branch's tests: unit 25 failed (3 touched files); `judge-evidence-live` 16 failed / 70 passed, same-run control green.
- Reproduce: `VF_LIVE_DOCKER=1 npx vitest run tests/integration/judge-evidence-live.test.ts`.
- Not run: full live on Node 22 or off Windows.

## Cost (20 CLI tests, one run each, same day, `bd14740` `src` vs `80eedb9`, limit 300 s, trigger 250 s)
- 1 command: 151.5 s vs 127.9 s. 3 commands: 222.2 s vs 241.3 s. 3 commands plus a setup `call`: 261.9 s vs 240.9 s.
- The setup-call shape passes the 250 s trigger. No limit changed; Chief decision owed (scale or parallelize).

## Open for the Chief
- A command effect read through `call`/`get` beside that command's checked exit code stays `could_not_check` and is refused at drafting (same shape as T's marker; needs new draft syntax).
- Accepted: a marker passed between two commands now passes; a vacuous command assertion beside an unasserted call still passes.

## Unmeasured Limits (`SPEC.md` section 8, limit 10)
- Any non-empty output that an empty workspace cannot produce counts as evidence. The text-based draft screen can be evaded.
- Earlier limits stand: self-lying code host, same-attempt leftovers, loopback (V guards required), `execve`, native add-ons.
- `pr1-holdout` byte-flip 30 s timeout under heavy load (not examined here).

## Next
- Adversarial QA & Reviewer judges the PR head. Chief decides cost trigger and call-read state. Then PR #5 controller loop (`.factory/TASKS.md`).
