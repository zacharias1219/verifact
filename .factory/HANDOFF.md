# Rolling Handoff - verifact
- Last Merged PR: PR #8 (out-of-process split of worker and code under test) squash-merged into `main` at `80eedb9` (2026-12-04, QA PASS on `240db8c`, review `PRR_kwDOV-cmIc8AAAABb_ewhw`)
- Current Branch / Active PR: `main` (`80eedb9`), no active PR; milestone retro recorded in `.factory/RETRO.md` (local `.factory/RETRO.md` and `HANDOFF.md` updates ready for next PR branch)

## Verified Baseline on `main` (`80eedb9`, PR #8)
- Checks on `240db8c` (Windows 11, Node 25.9.0 & 22.23.5, `node:22-alpine`): lint/typecheck/build clean; unit 1429 passed / 169 skipped; clean full live 1580 passed / 0 failed / 18 skipped (432 s); full live + 80 cleanup copies 1700 passed / 0 failed; QA holdouts 24/24; 0 leftover containers/networks; CI 5/5 green.
- Architecture shipped: host broker (`pairHarness`) mediates harness (uid `10002`), code host (uid `10001`), and per-command `docker exec` (uid `10003:10001`). Live denial test + control proves commands are refused code-host signals, fds, request/reply pipes, env, cwd, and `mkdtemp` folders both ways (red on `31389ba`).
- V guards stay required (close loopback debugger route; split does not). `T marker by file mode` and `T a signal to the worker` now expect `fail` (red on `31389ba`). Five `V parent id 0` cases relabeled.
- Cost (20 CLI tests, `1adf381`/`09f249a`, same `src`): 77–81.6 s (1 cmd), 200–224.8 s (3 cmds) vs 300 s limit (250 s trigger).
- Engineering decision for Topic-Lab: moving `exec` to a separate uid (`10003`) silently turned parent-signal security tests into vacuous passes (`ppid=0`); pairing every boundary shift with a red-on-base denial test + same-run control caught it (proof: `qa-attacks/verifact-pr8/EVIDENCE.md`).

## Accepted Limits & Open Follow-Ups (non-blocking)
- Unproven: code-host memory protection and cross-attempt surviving process cleanup (already blocked/cleaned on `31389ba`).
- Approved/open: self-lying code host, judge detection, same-attempt leftovers, loopback (V guards required), worker process start-up window, `execve`, native add-ons, self-driving code, loaded-machine cost, full live on Node 22 or off Windows.
- Follow-ups: log why a replay did not finish (one-off `could_not_check` on `ec4de10`); `pr1-holdout` byte-flip 30 s timeout under heavy load.

## Next Slice & Dependencies
- Next PR: per-requirement evidence rule, empty-workspace control (defect W), and PR #5 controller loop (`vf run`, `vf apply`, `vf list`, `vf inspect`, proof generator, mistakes-to-checks) in `.factory/TASKS.md`.
- Pilot status: PR 1 of 2 complete under 1 Dec Claude Sonnet 5.5 high baseline. Obtain fresh-chat (`openbot.start_new_chat`) acknowledgements from Lead Builder and Adversarial QA & Reviewer before dispatching the next PR.
