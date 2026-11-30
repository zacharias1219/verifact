# VeriFact (`vf`)

The coding agent can change the code, never the judge.

VeriFact is a local CLI for checking patches written by AI coding agents. Hidden tests are drafted in a separate room and approved by a person before the agent starts. The patch is then judged in an offline Docker container, and the result is `pass`, `fail`, or `could_not_check`. Missing or unreliable evidence should give `could_not_check`; the known exceptions are listed below.

## Status

In development, with no release. The full task loop is incomplete.

| Part | State on `main` |
|---|---|
| `vf init`, `vf verify`, `vf doctor`, `vf prove` | Available |
| Secret scanner, risk classifier, offline dependency prep | Built as modules |
| Examiner room, offline Judge, verdict parser | Built as modules; PR #4 merged without a QA PASS |
| Inspector-route fix (defect V) | Merged in PR #5 with a QA PASS for that route only |
| `vf run`, `vf apply`, `vf list`, `vf inspect` | Planned |
| `vf attacks`, golden eval suite | Planned |

Before the PR #4 merge, the live Docker suite at `81ed588` recorded 1,445 passed and 3 skipped on Windows 11. These are the project's own tests. At `fbeb7cc`, the PR #5 head, QA recorded 1,504 passed, 17 skipped and 0 failed in one full live run. The independent attack pass covers the inspector route only (see the security model below).

## How it works

1. A secret scan runs before committed files enter any room. No host folder is mounted.
2. The Examiner room sees the task and starting commit, and drafts hidden tests for human approval.
3. The Builder room produces a patch. Model keys stay on the host behind a proxy.
4. The Judge room runs with no network. Code under test runs as an unprivileged user, separate from the hidden tests and the harness.
5. The host parses a strict verdict and signs the record with Ed25519.

This is the target flow; `vf run` will connect these parts.

## Try it

Needs Node 22 or later, Git, and Docker Desktop for `vf prove`. Windows 11 is the tested platform. macOS rooms are unverified.

```sh
npm ci
npm run build
node dist/bin/vf.js doctor
node dist/bin/vf.js prove
```

## Security model & known limitations

The target claim is: **no cheat we can detect gets through**. VeriFact makes no claim of zero cheats. The independent attack pass is complete for the inspector route only: a dedicated Red Team Attacker agent wrote the attacks, and Adversarial QA & Reviewer ran and judged them. The claim stays unproven for the open surfaces in limit 2, and the evidence-defect fixes from PR #4 (Q to U) have not been independently attacked.

A process exit code can fail a run and can never pass it. A low-risk run with only visible checks returns `could_not_check` until the out-of-process harness runs those checks with token-bound results.

Known and accepted limits of a black-box judge:

1. **Judge detection.** A patch can detect that it is being judged and behave correctly only there. A black-box judge cannot prevent this. Randomizing the runtime path per run is planned as a partial mitigation; the path is fixed in the current code.
2. **Inspector and same-user access (defect V, strike 1).** The inspector route is closed on `main` as of `34b8778`: both processes start with `--disable-sigusr1` and handle SIGUSR1, the debugger-opening routes are refused, the guard is loaded into every worker thread, and an opened or refused debugger turns a `pass` into `could_not_check` (a real `fail` stays `fail`). This closes one route; the defect class stays open.
   - **Open and untested, owned by the out-of-process split slice:** `/proc/<pid>/fd`, worker memory, `execve`, native addons, and code that drives itself.
   - **Start-up windows:** the worker thread window is reachable and exploitable without the fix, and closed by it. The worker process window (a signal before its handlers exist) is a separate surface, still not shown reachable by a patch.
   - **Evidence limits:** measured on Windows 11, Docker Desktop and `node:22-alpine` only. Node older than 22.14 rejects `--disable-sigusr1`. The worker and harness SIGUSR1 handlers and the thread constructor guard have no live red test of their own; they are defence in depth behind the opener pins. The PASS rests on the Red Team Attacker's attacks plus QA's own, and QA's self-authored variants remain filter-limited.
3. **Forged worker replies.** Code in the worker can observe request ids and forge replies. This is an accepted limit with no defect opened: it adds no capability beyond judge detection (limit 1).
4. **Late exit.** Code that throws correctly and exits about 8 ms or more later can satisfy a negative assertion. Treated as theoretical.
5. **Verified platform.** The Judge lockdown is verified on `node:22-alpine` with Docker Desktop on Windows only. Other images and hosts are unverified.

There is also open work: in measured cases, a wrong patch can still get `pass` when a hidden test relies on weak output or side-effect evidence. A stricter evidence rule and an empty-workspace control are planned in later slices.

Treat a `pass` as evidence for the approved tests, and review the patch before applying it.

The full specification is in [.factory/SPEC.md](.factory/SPEC.md).

## License

See [LICENSE](LICENSE).
