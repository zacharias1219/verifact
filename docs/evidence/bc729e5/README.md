# Rerun on revision bc729e5

Measured 5 December 2026 (IST) on a fresh local clone of `bc729e50d38949574107f8fc6f0fa8591bb584f5`. Machine: Windows 11 (10.0.26300, x64), Node 25.9.0, Docker engine 29.9.3. Room images and the npm cache were already present. These are runs by the release engineer, separate from the independent QA run.

| Command | Result | Wall time |
| --- | --- | --- |
| `npm run check` (lint, typecheck, unit tests, build) | exit 0; 42 test files passed and 10 skipped; 1,616 tests passed, 201 skipped, 0 failed | unit tests 118 s |
| `npm ci` | exit 0 | 5 s |
| `npm run build` | exit 0 | 2 s |
| `vf doctor` | `Result: ready` | 1.2 s |
| `vf init`, temporary store | exit 0 | 3.8 s |
| `vf prove`, temporary store | 7 of 7 proofs passed | 44 s |
| `vf attacks` | 11 of 11 blocked, 0 rooms or networks left ([log](attacks.log)) | 230 s |
| `npm run evals` (run as `node dist/evals/run-evals.js`) | PASS ([summary](eval-summary.md), [raw runs](eval-summary.json)) | 487 s |
| `npm run journey` (run as `node scripts/journey.mjs`) | `JOURNEY PASSED`, 0 containers and 0 networks left | 86 s |
| `VF_LIVE_DOCKER=1 npx vitest run` | 52 of 52 files; 1,799 passed, 18 skipped, 0 failed | 757 s |
| README custom check example, through the real controller and Judge | correct patch `pass`, patch with `console.log` `fail`, 0 rooms left | not timed |

The first `vf prove` attempt in this rerun failed because `vf init` had not been run. The earlier README listed the commands in that order; the quickstart now runs `vf init` first.
