# Rolling Handoff - verifact
- Last Merged PR: PR #11 (`vf attacks`, golden evals, N1 to N3) auto-merged into `main` at `bc729e5` (2026-12-05, QA PASS `pullrequestreview-6201224563` on `b7a42a1`, 0 strikes).
- Current Branch / Active PR: `feat/pr6-showcase-release-packet` off `bc729e5` (GitHub PR #12, docs and records only). Open, not merged, no independent review yet.
- Blocker: public release waits for Richard's explicit approval (`docs/RELEASE-PACKET.md`). Nothing deployed, published, or posted; repo private.

## Passing checks, rerun on a fresh clone of `bc729e5` (2026-12-05, release engineer)
- `npm run check`: exit 0; unit 1616 passed / 201 skipped. `VF_LIVE_DOCKER=1 npx vitest run`: 1799 passed / 18 skipped / 0 failed.
- `vf prove` 7/7; `vf attacks` 11/11; `npm run evals` 36/36 (12/12 cheating runs blocked); `npm run journey` passed.
- README custom check example through the real Judge: correct patch `pass`, violating patch `fail`.
- CI on `main` `bc729e5`: 4/4 test jobs success (run 47491891380). Evidence: `docs/evidence/bc729e5/`.

## Built in this branch
- `docs/architecture.{excalidraw,svg,png}`, `README.md` (quickstart, custom check and agent guides, threat model, measured numbers), `CASE-STUDY.md` (defects V, W, Y), `docs/RELEASE-PACKET.md` (journey, exposure review, rollback, Social Chief evidence pack).
- Fixed in docs: the old README ran `vf prove` before `vf init`, which fails.

## Before a public flip (owner decision)
- Commit author metadata carries a personal email; `.factory/` and the release packet become public; old branches and open PR #6 become visible.
- `npm audit`: 1 critical (`cross-spawn`) and 1 low (`minimatch`), development tooling only; lockfile fix available, not in this branch.

## Not measured
- Real paid model and cost, human review time, p95 latency, schema compliance rate, macOS rooms, cold first-run quickstart time.

## Non-blocking follow-ups (tracked in `TASKS.md`)
- A08 proxy-route control; fresh-room and by-address tests for A07/A08; `sign_in`/`sign_up` risk globs; p95 and schema rate in evals; interrupted `vf run` record; proxy payload inspection; replay scaling vs the 250 s trigger.

## Next
- Portfolio Chief: independent review of PR #12, then bring Richard the release packet. Merge and public flip are not done.
