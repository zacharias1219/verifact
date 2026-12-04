# Rolling Handoff - verifact
- Last Merged PR: PR #10 (PR #5 controller loop: `vf run`, `vf apply`, `vf list`, `vf inspect`, proof generator, mistakes-to-checks, Judge `git apply` LF fix) auto-merged into `main` at `3647919` (2026-12-05, QA PASS on `4d3e5a4`, 0 strikes).
- Local `main`: synced at `3647919` (`.factory/HANDOFF.md`, `RETRO.md`, `TASKS.md` updated locally; fold into PR #6 branch, do not push directly to `main`).
- Active PR / Blocker: none. First autonomous merge under 2026-12-05 chief-led charter.

## Verified State on `3647919` (QA PASS on `4d3e5a4`)
- Lint, typecheck, build clean; unit 1552 passed / 200 skipped; full live Docker 1734 passed / 0 failed / 18 skipped; CI 5/5 green; 0 leftover test containers.
- Independent QA: 35/35 unit + 14/14 Docker holdouts; Low/Normal/High CLI user journey passed; Judge LF fix proved red on `4dcd774` (added + modified) and green on head; simulated terminal + real Ctrl+C passed; proof HTML verified in browser (desktop + mobile, no scripts/external requests).

## Chief Rulings & Open Follow-Ups (non-blocking)
- **N1 (fix in PR #6):** Treat whitespace as a word separator in `src/risk/risk-classifier.ts` line 76 (`src/auth helper.js` -> High risk) + unit test.
- **N2 (fix in PR #6):** Builder model-call timeout must report timeout, not `$2.50` spend cap + unit test.
- **N3 (fix in PR #6):** Clean up the temp export folder in `finally` on Ctrl+C interrupt (signed record on Ctrl+C optional).
- **N4 (optional cleanup):** Fail fast on non-TTY `vf run` before calling Examiner.
- **Separate follow-ups:** PR #2 host proxy request inspection (reject provider web-search/fetch tool payloads); replay scaling vs 250 s trigger; dev-only `cross-spawn` lint advisory; `pr1-holdout` 30 s timeout under heavy load.

## Next
- Fresh-chat resets queued for Lead Builder and Adversarial QA & Reviewer.
- Next slice (PR #6 code/evals): `vf attacks` (11 automated TDD safety attack tests) + Golden Eval Benchmark Suite (`evals/run-evals.ts`, 12 scenarios) + N1/N2/N3 fixes. Then on-demand Release, Infra & Showcase Engineer for diagram, README, CASE-STUDY, and complete public release packet.
