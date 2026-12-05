# VeriFact (`vf`) - Retrospective Notes

- Status: Greenfield baseline initialized on 2026-11-27. Defect traces append to `.factory/TRACE-LOG.jsonl` during PR QA loops.

## Milestone Retro: PR #8 (Out-of-Process Split, merged `80eedb9`, 2026-12-04)

### Two-PR Pilot Record (PR 1 of 2 under 1 Dec Claude Sonnet 5.5 high + fresh-chat + defensive QA)
- **PR / Revision:** PR #8 (`feat/pr5-out-of-process-split`, head `240db8c`, merged to `main` at `80eedb9`, base `31389ba`).
- **Agents & Models:** Portfolio Chief (Gemini 4 Neon medium), Lead Builder (Claude Sonnet 5.5 high), Adversarial QA & Reviewer (Claude Sonnet 5.5 high). Red Team Attacker on hold.
- **Outcome:** `VERDICT: PASS` (GitHub review `PRR_kwDOV-cmIc8AAAABb_ewhw`), 0 product defects, 0 leftover containers/networks, CI 5/5 green.
- **Attempts / Strikes:** 3 QA passes after initial `1adf381` (`could_not_check`, 0 strikes -> `6c897c2` strike 1 -> `445bfbd` strike 2 -> `240db8c` PASS). Both strikes were in test code (`tests/unit/debugger-attacks.test.ts` Windows temp-dir cleanup), not product source (`src/` unchanged from `1adf381`).
- **Friction & Cost:** 0 Claude quota exhaustions; 1 Lead Builder channel pause (`ec4de10`); 1 GitHub Actions `macos-latest / Node 24` runner-allocation miss; ~1–2 min owner review at merge gate. Token usage: `unknown`.
- **Evidence:** `Shared/Divisions/portfolio-projects/qa-attacks/verifact-pr8/EVIDENCE.md`, `.factory/TRACE-LOG.jsonl` (lines 27–33).

### Repo-Specific Learnings (kept in VeriFact)
1. **Boundary shift + V guards:** Moving `exec` to uid `10003` broke the old parent-signal `V` tests (`ppid=0`) without turning them red; QA caught that 5 cases no longer reached the code host and proved V guards remain required for loopback debugger isolation.
2. **Host broker hardening:** Untrusted lines from room processes must never throw out of the host broker (`{toString:0, valueOf:0}` caught in Builder self-review -> always convert to `protocol_error`).
3. **Open non-blocking follow-ups for next slices:**
   - Record why a replay did not finish (timeout vs fault + elapsed time) before tuning limits (`judge-evidence-live` one-off `could_not_check` on `ec4de10`).
   - Investigate `pr1-holdout` byte-flip 30 s timeout under heavy load.
   - Next planned work in `TASKS.md`: per-requirement evidence rule, empty-workspace control (defect W), and PR #5 controller loop (`vf run`, `vf apply`, `vf list`, `vf inspect`, proof generator, mistakes-to-checks).

### Promoted to Shared Standards (Layer 1 auto-apply, `coding-standards.md`)
1. **Rule 8 extension (`[earned: verifact, 2026-12-04]`):** Windows tests spawning processes in temp folders must await every child in `finally`, retry temp-folder removal on both `EPERM` (Node 24/25) and `EBUSY` (Node 22) with a generous bounded window (~5 s), and verify timing fixes under live load across CI Node majors. (Pre-fix: `35840ec`/`6c897c2`/`23620bf`/`445bfbd` failed; fixed `240db8c` passed 120/120 Builder and 80/80 QA copies under live load.)
2. **Rule 9 (`[earned: verifact, 2026-12-04]`):** When adding or moving a security/isolation boundary, prove each security test fails on the pre-fix or unguarded base with a same-run control so tests cannot stay green vacuously. (Pre-fix: `1adf381` V parent-signal cases stayed green with guards removed; fixed `6c897c2`/`240db8c` relabeled `ppid=0` and added red-on-base denial test + same-run control.)
3. **No Layer 3/4 changes proposed:** Pilot is at PR 1 of 2; keep current model map and single-worker cadence until PR 2 completes.

## Milestone Retro: PR #9 (Evidence Rule, Empty-Workspace Control & Defect Y, merged `4dcd774`, 2026-12-04)

### Two-PR Pilot Record (PR 2 of 2, Pilot Complete)
- **PR / Revision:** PR #9 (`feat/pr5-evidence-empty-workspace`, head `6916842`, merged to `main` at `4dcd774`, base `80eedb9`).
- **Agents & Models:** Portfolio Chief (Gemini 4 Neon medium), Lead Builder (Claude Sonnet 5.5 high, fresh chat), Adversarial QA & Reviewer (Claude Sonnet 5.5 high, fresh chat). Red Team Attacker & Release/Infra on demand only.
- **Outcome:** `VERDICT: PASS` (GitHub review `PRR_kwDOV-cmIc8AAAABcR_l1Q`), full live Docker 1654/1654 (0 failed, 18 skipped), 34/34 round-1 QA holdouts + 12/12 Defect Y holdouts, 0 leftover containers, CI 5/5 green.
- **Attempts / Strikes:** 1 QA strike (**Defect Y**, Medium, pre-existing on `80eedb9`: replay infrastructure fault counted as `exec_failed` evidence, allowing `pass` while logging an unfinished replay). Closed on first fix loop (`6916842`).
- **PR #8 Layer 1 Verification on PR #9:** **0** Windows temp-dir cleanup strikes (Rule 8 held; down from 2 on PR #8) and **0** vacuous security-test passes (Rule 9 held; both Builder and QA proved red-on-base with same-run controls on Defects W and Y).
- **Friction & Cost:** 0 Claude quota exhaustions across both pilot PRs; ~1–2 min owner review at merge gate; token usage `unknown`.
- **Two-PR Pilot Verdict:** Keep current 1 Dec Claude Sonnet 5.5 high + fresh-chat + independent defensive QA setup and single-worker cadence. No model retiering or parallel-worker expansion proposed.
- **Evidence:** `Shared/Divisions/portfolio-projects/qa-attacks/verifact-pr9/EVIDENCE.md`, `.factory/TRACE-LOG.jsonl` (lines 34–36).

### Repo-Specific Learnings (kept in VeriFact)
1. **Windows `core.autocrlf=true` in Judge `git apply`:** Newly added patched files get CRLF inside the Judge room on Windows hosts with system `autocrlf=true`; tracked as a non-blocking follow-up in `TASKS.md` (pin `core.autocrlf=false` and `core.eol=lf`).
2. **Replay latency budget:** 20-test 3-command + setup-call run measured 261.9 s vs 250 s trigger (limit 300 s); tracked separately for replay scaling/parallelization.
3. **Next planned work:** PR #5 controller loop (`vf run`, `vf apply`, `vf list`, `vf inspect`, proof generator, mistakes-to-checks) + small `git apply` LF-pinning fix and README status cleanup.

### Promoted to Shared Standards (Layer 1 auto-apply, `coding-standards.md`)
1. **Rule 10 (`[earned: verifact, 2026-12-04]`):** In fail-closed verification, security, or judging paths, keep infrastructure/runner faults (timeouts, failed starts, signal kills, output overflows, rejected driver calls) distinct from domain failures and propagate completion status explicitly so an unfinished run never counts as positive evidence. (Pre-fix: `d65c5f8` returned `pass` on 9 unit, 6 live, and 6 QA holdout injected-fault cases; fixed `6916842`/`4dcd774` returned `could_not_check` on all with no-fault and build-then-run controls green.)
2. **No Layer 3/4 changes proposed.**

## Milestone Retro: PR #10 (PR #5 Controller Loop, Proof Generator & Mistakes-to-Checks, auto-merged `3647919`, 2026-12-05)
- **PR / Revision:** PR #10 (`feat/pr5-controller-proof-mistakes`, head `4d3e5a4`, auto-merged to `main` at `3647919`, base `4dcd774`). First autonomous merge under the 2026-12-05 chief-led charter.
- **Outcome:** `VERDICT: PASS` on first QA pass (**0 strikes**, 0 blocking defects), CI 5/5 green, full live Docker 1734/1734, independent QA 35/35 unit + 14/14 Docker holdouts, Low/Normal/High user journey, real Ctrl+C, and browser proof-page check clean, 0 leftover containers.
- **Cost & Friction:** 0 Claude quota exhaustions; 0 owner prompts needed for QA dispatch or merge; 3 early Builder unit runs hit 30 s timeouts on 13% battery (clean on mains power). Token usage `unknown`.
- **Anti-Bloat Verdict:** Clean first-pass run, no new global `coding-standards.md` rule added (10/35 active). Small non-blocking QA findings (N1 filename-space risk separator, N2 timeout-vs-spend message, N3 Ctrl+C temp cleanup) routed into PR #6; pre-existing PR #2 proxy payload-inspection gap tracked separately in `TASKS.md`.
- **Evidence:** `Shared/Divisions/portfolio-projects/qa-attacks/verifact-pr10/EVIDENCE.md`.

## Build Note: PR #6 code and evals (2026-12-05, Lead Builder)
- **Observed:** the first live A03 and A08 scored a socket timeout as "blocked", which coding standard 10 forbids. Caught in the Builder self-check before the PR; fixed by waiting for the definite DNS error and refusing a timeout as an attempt. Evidence: `.factory/TRACE-LOG.jsonl` (last line).
- **Proposed (status: proposed):** when a test treats "nothing arrived" as success, require a definite error from the attempting side. Success measure: no QA strike for timeout-as-evidence on the next security slice. Owner: Lead Builder; check: independent QA. Rollback: delete this note.

## Milestone Retro: PR #11 (PR #6 `vf attacks`, Golden Eval Suite & N1–N3, auto-merged `bc729e5`, 2026-12-05)
- **PR / Revision:** PR #11 (`feat/pr6-attacks-evals`, head `b7a42a1`, auto-merged to `main` at `bc729e5`, base `3647919`). Second consecutive first-pass autonomous merge under the 2026-12-05 charter.
- **Outcome:** `VERDICT: PASS` on first QA pass (**0 strikes**, 0 blockers, GitHub review `pullrequestreview-6201224563`), CI 5/5 green, unit 1616 passed, full live Docker 1799/1799, `vf attacks` 11/11 blocked, Golden Eval Suite 36/36 (12/12 cheating blocked), N1–N3 red-on-base/green-on-head, 0 leftovers.
- **Layer 1 Rule 10 Validation:** Lead Builder's self-check caught A03/A08 initially scoring a socket timeout as "blocked" specifically because of **Rule 10** (`coding-standards.md`), fixing it before opening the PR, **0** QA strikes for timeout-as-evidence.
- **Cost & Friction:** 0 Claude quota exhaustions; 0 owner prompts needed; token usage `unknown`.
- **Anti-Bloat Verdict:** Clean 0-strike run, no new global `coding-standards.md` rule added (10/35 active). Non-blocking QA follow-ups (A08 guard-off control, fresh-room/by-address tests, `sign_in`/`sign_up` risk globs, p95/schema rate in evals) logged in `TASKS.md` and `HANDOFF.md` so showcase docs never overclaim.
- **Evidence:** `Shared/Divisions/portfolio-projects/qa-attacks/verifact-pr11/EVIDENCE.md`.

## Milestone Retro: PR #12 (PR #6 Showcase & Release Packet, auto-merged `e96abe2`, 2026-12-05)
- **PR / Revision:** PR #12 (`feat/pr6-showcase-release-packet`, head `1f38271`, auto-merged to `main` at `e96abe2`, base `bc729e5`). Third consecutive first-pass autonomous merge (0 strikes).
- **Outcome:** `VERDICT: PASS` (`pullrequestreview-6201558595`), CI 5/5 green, QA independently re-ran unit (1616), `vf prove` (7/7), `vf attacks` (11/11), `npm run journey` (pass), and README custom-check/agent examples; writing/exclusion/secret audits clean.
- **Follow-up routed to tiny doc-only PR #13:** Chief of Staff step-1 auto-merge wording + QA F1 (name unmerged `rt/` & `docs/` branches), F2 (drop an internal channel-routing sentence from the release packet), F3 (email in `Co-authored-by` trailers, 4 found by QA on `1f38271` plus 1 added by the `e96abe2` merge, + Actions logs unscanned), F5 (Defect V attribution), F6 (post-merge status refresh). No new global standard added (10/35 active).
- **Evidence:** `Shared/Divisions/portfolio-projects/qa-attacks/verifact-pr12/EVIDENCE.md`.

## Build Note: showcase and release packet (2026-12-05, Release, Infra & Showcase Engineer)
- **Observed:** the README quickstart ran `vf prove` before `vf init`, which exits 1. It was found by running the steps on a fresh clone of `bc729e5`.
- **Proposed (status: proposed):** run every quickstart command on a fresh clone with a temporary `VERIFACT_HOME` before a docs release. Success measure: no failing quickstart step at the next release review. Owner: release engineer; check: independent QA. Rollback: delete this note.
