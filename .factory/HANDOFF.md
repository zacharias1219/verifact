# Rolling Handoff - verifact
- Last Merged PR: PR #12 (showcase and release packet) auto-merged into `main` at `e96abe2` (2026-12-05, QA PASS `pullrequestreview-6201558595` on `1f38271`, 0 strikes). Same tree as `1f38271`.
- Current Branch / Active PR: `feat/pr6-release-packet-polish` off `e96abe2` (docs and `.factory/` only). Open, awaiting independent QA; not merged.
- Blocker: the public visibility flip waits for Richard's exact approval (`docs/RELEASE-PACKET.md`). Nothing deployed, published, or posted; repo private.

## Passing checks
- Code `bc729e5`, release engineer: unit 1616 passed / 201 skipped; live Docker 1799 passed / 18 skipped / 0 failed; `vf prove` 7/7; `vf attacks` 11/11; `npm run evals` 36/36; `npm run journey` passed.
- QA on `1f38271`: `npm run check`, `vf prove` 7/7, `vf attacks` 11/11, `npm run journey` passed, README examples through the real Judge.
- This branch: `npm run check` and CI results are recorded on its pull request.

## Changed in this branch
- Release packet: post-merge status and steps, QA link, two unmerged branches, email in squash commit trailers, unscanned Actions logs, one internal sentence removed.
- Case study defect V: control-removal run attributed to the Builder. `RETRO.md`: PR #12 milestone.

## Before a public flip (owner decision)
- Personal email in author fields and in `Co-authored-by` trailers of `80eedb9`, `4dcd774`, `3647919`, `bc729e5`, `e96abe2`. Squash merging this branch can add another.
- Keep or delete unmerged `rt/pr5-oop-split-attacks` and `docs/pr5-per-requirement-evidence`.
- `.factory/` and the release packet become public, as do old branches, open PR #6, and unscanned GitHub Actions logs. Earlier wording stays in history.
- `npm audit`: 1 critical (`cross-spawn`) and 1 low (`minimatch`), development tooling only; lockfile fix available, not applied.

## Not measured
- Real paid model and cost, human review time, p95 latency, schema compliance rate, macOS rooms, cold first-run quickstart time.

## Non-blocking follow-ups (tracked in `TASKS.md`)
- A08 proxy-route control; fresh-room and by-address tests for A07/A08; `sign_in`/`sign_up` risk globs; p95 and schema rate in evals; interrupted `vf run` record; proxy payload inspection; replay scaling vs the 250 s trigger.
- QA PR #12 info items F4, F7, F8, F9 are not addressed here.

## Next
- Portfolio Chief: independent QA on this PR, then bring Richard the release packet. The public flip is not done.
