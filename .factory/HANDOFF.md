# Rolling Handoff - verifact
- Active PR: #10 `feat/pr5-controller-proof-mistakes` off `main` `4dcd774` (controller loop). Open, not merged, awaiting Adversarial QA & Reviewer.
- Last merged PR: PR #9 at `4dcd774` (QA PASS `PRR_kwDOV-cmIc8AAAABcR_l1Q` on `6916842`).
- Blocker: none for review. Merge needs a QA verdict and Richard's merge gate.

## Delivered in PR #10
- `vf run` (Claude Code adapter, approval gates, 3 attempts / 10m / 5m / $2.50, redacted retries), `proof.md` + `proof.html` signed in `record.json` with `suiteDigest`.
- `vf apply`, `vf list`, `vf inspect`, candidate checks (2+ assertion failures), idle-check flag (20 runs), `npm run journey`.
- Fixed: Judge `git apply` line endings (3 cases red on `4dcd774`); diff parser trailing tab on paths with spaces.

## Verification (Windows 11, Node 25.9.0, Docker 29.9.3; CI result is on the PR)
- Lint, typecheck, build clean. Full live Docker suite on `22d94c8`: 1734 passed, 18 skipped, 0 failed; 0 containers and networks left.
- `a6763b2` changes only test timeouts in 3 new files.
- `npm run journey` passed on the `22d94c8` content: Low, Normal with retry, High refused and approved, candidate and standing check.
- Installed `vf inspect` in a Windows pseudo console: `a` approved, Ctrl+C approved nothing.
- Not green: unit-only runs after the live run had 3 to 5 failures on a slow host (battery 13% when sampled): 30 s timeouts and timing cases in `pr2-holdout` and `harness-runtime` (unchanged files). The last failing files passed with one worker (435 passed, 8 skipped).

## QA Focus
- `tests/holdout/pr1-holdout.test.ts`: stub-exit check moved from `vf run` to `vf attacks`.
- Approval gates, spend cap, retry redaction, `vf apply` refusals, host patch extraction, interrupt cleanup.

## Open Limits
- No real model call made. macOS rooms unverified. Real signal interrupt of a live run unverified.
- Proxy does not inspect request bodies: provider-side web tools are an egress route (from PR #2, code reading, `SPEC.md` §8 limit 11). Needs a Chief ruling on a follow-up.
- Low risk can never pass (`SPEC.md` §4). "User-reported slip" trigger not built. Codex adapter not implemented.
- Earlier limits stand (`SPEC.md` §8).

## Open Follow-Ups (non-blocking)
- Replay scaling/parallelization (261.9 s vs 250 s trigger on the 20-test case).
- Load sensitivity of `pr1-holdout` and `record-bundle` byte-flip, DPAPI, and the two timing cases above.
- Visible checks through the harness, Python judge image, digest-pinned images, Windows symlink patches.

## Next
- Adversarial QA & Reviewer judges PR #10. Then PR #6 (`vf attacks`, evals) per `.factory/TASKS.md`.
