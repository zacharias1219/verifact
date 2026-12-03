# VeriFact (`vf`) - Retrospective Notes

- Status: Greenfield baseline initialized on 2026-11-27. Defect traces append to `.factory/TRACE-LOG.jsonl` during PR QA loops.

## Milestone Retro — PR #8 (Out-of-Process Split, merged `80eedb9`, 2026-12-04)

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
