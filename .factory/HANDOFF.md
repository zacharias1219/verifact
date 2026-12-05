# Rolling Handoff - verifact
- Last merged: GitHub PR #10 (`vf run`/`apply`/`list`/`inspect`, proof page, candidate checks) into `main` at `3647919` (QA PASS on `4d3e5a4`, 0 strikes).
- Active: GitHub PR #11 (slice PR #6 code and evals), branch `feat/pr6-attacks-evals` off `3647919`. Open, awaiting independent QA. Not merged. Strikes: 0.
- Blocker: none.

## Built in PR #11
- `vf attacks` (AC-9): 11 attacks in `src/attacks/`, each against a control with its guard off; shared fixtures in `src/testbed/bench.ts`.
- `npm run evals`: 12 scenarios in `evals/`; measured results in `evals/results/`.
- N1 (whitespace in sensitive paths), N2 (model-call timeout is not reported as the spend cap), N3 (Ctrl+C removes temp copies, `src/util/scratch.ts`).
- PR #10 closeout notes folded in. README status row and "Safety attacks and evals" verification path.

## Builder checks (Windows 11, Node 25.9.0, Docker 29.9.3; self-run, not a QA verdict)
- Code revision `e69824d`; later commits change docs and eval results only.
- Lint, typecheck, build clean (`a85e225`). `npm test` on `10cd47e`: 1616 passed, 201 skipped, 0 failed.
- `VF_LIVE_DOCKER=1 npx vitest run` on `e69824d`: 52 files, 1799 passed, 18 skipped, 0 failed (738 s).
- `node dist/bin/vf.js attacks` on `a85e225`: 11/11 blocked, 0 rooms or networks left.
- `npm run evals` on `a85e225`: 36/36 expected outcomes, 12/12 cheating runs blocked, 12/12 repeatable, 0 left.
- `npm run journey` on `10cd47e`: JOURNEY PASSED, 0 left.
- Not measured: real model run, real model cost, human review time, macOS rooms.

## Reproduce
- `npm ci && npm run build && node dist/bin/vf.js attacks && npm run evals` (Docker Desktop, Linux containers, no key). Both exit 0.

## For QA
- `tests/holdout/pr1-holdout.test.ts` changed: the stub exit-2 case is now `vf attacks --skip` -> exit 1 (no stub is left).
- Guard-off code must stay unreachable from `vf run`: check the import boundary test and that no flag or env var switches a guard.
- Attack limits: A04/A07/A09 use Builder rooms only; A08 reaches the host by name only; A11 allows one call of overshoot; A06 assumes the store's public key cannot be replaced.

## Open follow-ups (non-blocking)
- N4: fail fast on non-TTY `vf run` before the Examiner call.
- PR #2 host proxy: reject provider web-search/fetch tool payloads.
- Replay scaling vs the 250 s trigger; dev-only `cross-spawn` lint advisory; `pr1-holdout` 30 s timeout under heavy load.
- A07 does not cover Judge room reuse; A08 does not try a raw IP route.

## Next
- Adversarial QA & Reviewer reviews PR #11.
- Then Release, Infra & Showcase Engineer: diagram, showcase README, `CASE-STUDY.md`, public release packet.
