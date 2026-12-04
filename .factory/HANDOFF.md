# Rolling Handoff - verifact
- Last Merged PR: PR #9 (PR #5 slice 3: empty-workspace control, per-requirement evidence rule, replay reasons, Defect Y) squash-merged into `main` at `4dcd774` (2026-12-04, QA PASS `PRR_kwDOV-cmIc8AAAABcR_l1Q` on `6916842`).
- Local `main`: synced at `4dcd774` (`.factory/RETRO.md`, `HANDOFF.md`, `TASKS.md` updated locally; fold into the next PR branch, do not push directly to `main`).
- Active PR / Blocker: none. Two-PR Claude pilot complete (PR #8 + PR #9); keep current model map and fresh-chat cadence.

## Verified State on `4dcd774` (QA PASS on `6916842`)
- Lint, typecheck, build clean; unit 1474 passed / 198 skipped; full live Docker 1654 passed / 0 failed / 18 skipped; 0 leftover test containers; CI 5/5 green.
- QA holdouts: 34/34 round-1 + 12/12 Defect Y holdouts green; Defect W (7/7 vacuous forms) red on `80eedb9` and green on head; Defect Y (9 unit + 6 live + 6 QA) red on `d65c5f8` and green on head with controls.

## Accepted Limits (`SPEC.md` §8, limit 10)
- Empty-workspace run still counts exit 129–192 as an answer (Chief ruling).
- Command effect read via `call`/`get` beside a checked exit code stays `could_not_check` and is refused at drafting (Chief ruling).
- A correct test where omitting one command causes another to hang, die by signal, or overflow is `could_not_check`.
- Earlier limits stand: self-lying code host, same-attempt leftovers, loopback (V guards required), `execve`, native add-ons.

## Open Follow-Ups (non-blocking)
- Pin `core.autocrlf=false` and `core.eol=lf` on the Judge's `git apply` (Windows host CRLF on added files, `.factory/TASKS.md`).
- Update `README.md` / `SPEC.md` pending-QA wording on next PR.
- Track replay scaling/parallelization (20-test 3-cmd + setup-call hit 261.9 s vs 250 s trigger).
- `pr1-holdout` byte-flip 30 s timeout under heavy load.

## Next
- Fresh-chat resets queued for Lead Builder and Adversarial QA & Reviewer.
- Next slice: PR #5 controller loop (`vf run`, `vf apply`, `vf list`, `vf inspect`, proof generator, mistakes-to-checks) per `.factory/TASKS.md`.
