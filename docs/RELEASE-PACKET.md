# VeriFact release packet

Status: **candidate, awaiting the owner's exact approval to make the repository public**. The showcase documentation is merged into `main` (pull request #12, `e96abe2`). The repository is private. Nothing has been deployed, published, or posted.

## What a release means here

VeriFact is a local command-line tool. It has no hosted service, so there is no production deploy, database, health endpoint, error monitoring, or live URL. `package.json` is marked private, so nothing is published to npm. The one release action on the table is changing the visibility of `github.com/zacharias1219/verifact` from private to public.

## Tested revision

| Item | Value |
| --- | --- |
| Code revision | `bc729e50d38949574107f8fc6f0fa8591bb584f5` (`main`, pull request #11) |
| Tree | `c5097920fd9a58511f919779e502d122cfd513bc`, identical to the QA-passed head `b7a42a14b6873b54fa0212d05b2851e73d5dc646` |
| Independent QA | `VERDICT: PASS` on `b7a42a1`, 0 strikes |
| Showcase documentation | Pull request #12, merged as `e96abe2`, tree identical to the QA-passed head `1f38271601a7080c3b263ccd68020dcf92b50235`. Documentation, diagrams, and project records only. No file under `src/`, `bin/`, `tests/`, `evals/`, `scripts/`, or the CI workflow changed. `evals/results/` keeps the earlier run measured on `a85e225` |
| Independent QA of the showcase | `VERDICT: PASS` on `1f38271`, 0 strikes |
| Built artifact | None published. Users build from source with `npm ci && npm run build` |

A QA pass covers the revision it names. Documentation changes made after `1f38271` are outside that pass, and each needs its own verdict, recorded on its pull request.

## User journey

| Step | Command | Expected | Evidence |
| --- | --- | --- | --- |
| Check the machine | `node dist/bin/vf.js doctor` | `Result: ready` | Rerun on `bc729e5`, below |
| Prove the rooms | `vf init`, then `vf prove` | 7 of 7 proofs | Rerun on `bc729e5`, below |
| Attack the rules | `vf attacks` | 11 of 11 blocked, nothing left behind | QA and rerun on `bc729e5` |
| Measure the loop | `npm run evals` | 36 of 36 expected outcomes | QA and rerun on `bc729e5` |
| Walk the CLI | `npm run journey` | `JOURNEY PASSED` | Rerun on `bc729e5`; QA verified on `1f38271` (same code as `bc729e5`) |
| Run a real task | `vf run` with a paid key | Not verified | Never run against a real model |

Full steps are in the [README quickstart](../README.md#quickstart-on-windows-11-about-10-minutes).

## Release evidence

Rerun by the release engineer on a fresh clone of `bc729e5` ([full table](evidence/bc729e5/README.md)):

- Lint, typecheck, build: exit 0. Unit: 1,616 passed, 201 skipped, 0 failed.
- Full live Docker suite: 1,799 passed, 18 skipped, 0 failed.
- `vf prove` 7 of 7. `vf attacks` 11 of 11 blocked. `npm run evals` PASS, 36 of 36. `npm run journey` passed.
- Containers and networks carrying a VeriFact label after the runs: 0.
- CI on `main` at `bc729e5`: Windows and macOS, Node 22 and 24, all four jobs successful ([run](https://github.com/zacharias1219/verifact/actions/runs/47491891380)). CI runs no live Docker tests.

QA links (readable by repository members until the repository is public):

- [Pull request #12, QA verdict on `1f38271`](https://github.com/zacharias1219/verifact/pull/12#pullrequestreview-6201558595)
- [Pull request #11, QA verdict on `b7a42a1`](https://github.com/zacharias1219/verifact/pull/11#pullrequestreview-6201224563)
- [Pull request #10, controller loop](https://github.com/zacharias1219/verifact/pull/10)
- [Pull request #9, defects W and Y](https://github.com/zacharias1219/verifact/pull/9)
- [Pull request #8, process split](https://github.com/zacharias1219/verifact/pull/8)
- [Pull request #5, defect V](https://github.com/zacharias1219/verifact/pull/5)

The full QA evidence files and holdout tests are kept outside this repository, so a public reader cannot open them.

## Open risks carried into a release

- No call to a real model, so no real cost, quality, or reliability figure exists.
- Human review time, p95 latency, schema compliance rate, and macOS rooms are unmeasured.
- The first Examiner and Judge pull request merged without a QA pass, and its evidence-defect fixes have not been independently attacked.
- The proxy does not inspect request bodies, so provider-side web tools remain reachable through a direct API call.
- `sign_in` and `sign_up` paths rate Normal instead of High.
- An interrupted `vf run` writes no signed record.
- `npm audit` on `bc729e5` reports one critical advisory (`cross-spawn`) and one low (`minimatch`), both in development tooling. The package declares no runtime dependencies. A lockfile update is available and is recommended before a public flip; it is outside this documentation pull request.

## What a public flip exposes

Check each before approving.

| Exposed | Finding |
| --- | --- |
| Commit author metadata | Most commits carry a personal email address as author. The same address is in the `Co-authored-by` message trailer of the squash commits `80eedb9`, `4dcd774`, `3647919`, `bc729e5`, and `e96abe2`, and later squash merges can add it again. It becomes public with the history. Changing author fields alone leaves the trailers. Removing both means rewriting shared history or publishing a fresh repository |
| `.factory/` and this file | Internal build records, agent role names, defect history, and the owner's name become public |
| Branches and pull requests | Old feature branches, all pull request text, and the still-open pull request #6 become visible |
| Unmerged branch `rt/pr5-oop-split-attacks` | Three adversarial security test files against the Judge, never merged into `main`, with no pull request. A flip publishes them. The owner decides to keep or delete the branch first |
| Unmerged branch `docs/pr5-per-requirement-evidence` | Earlier work-in-progress commits, including a documentation commit (`c0ba987`) that is not on `main`, with no pull request of its own. A flip publishes them. The owner decides to keep or delete the branch first |
| GitHub Actions run logs | Logs of past workflow runs become public. They have not been scanned for secrets, personal data, or local paths |
| Excluded names | A word search of tracked files, all history, and pull request text found none |
| Secrets | A pattern search of all history found one match, a test assertion for a key header string. GitGuardian runs on pull requests. Neither search proves absence |
| Local paths | None found in tracked files, history, or pull request text |

## Release steps

Pull requests inside the approved plan merge automatically after a QA `VERDICT: PASS` and green checks; pull request #12 merged this way. The public visibility flip is gated by the owner's exact approval.

1. Confirm that no documentation pull request for this packet is still open.
2. Confirm CI is green on the current `main`, and name that commit in the approval request.
3. After the owner approves, change visibility: `gh repo edit zacharias1219/verifact --visibility public --accept-visibility-change-consequences`.
4. Signed out, open the repository, the README diagram, and the case study, then clone into an empty folder and run `npm ci && npm run build`.
5. Hand the evidence pack below to Social Chief.

## Rollback plan

| Problem | Action | Limit |
| --- | --- | --- |
| Wrong or unsafe wording in the docs | Revert the merge commit of the pull request that added the wording (`e96abe2` for the showcase) through a new pull request | Earlier text stays in history |
| Something that must not be public | `gh repo edit zacharias1219/verifact --visibility private --accept-visibility-change-consequences`, and rotate any exposed credential | Clones, forks, and caches made while public cannot be recalled |
| Code regression after a later change | Revert that change through a pull request; `bc729e5` is the reference revision for this packet | A revert needs its own checks |
| A user wants it gone | Delete the clone and `%LOCALAPPDATA%\VeriFact`, then `docker rmi verifact/claude-code:2.1.336` | Deleting the store also deletes signing keys and past records |

## Evidence pack for Social Chief

Use only after the owner approves the release. Every claim must stay inside this section.

**Architecture summary.** A local CLI that judges AI-written patches. Hidden tests are drafted in their own container and approved by a person. The coding agent works in a second container, with the model key held by a host proxy. The patch is judged in an offline container where patched code, test commands, and the test harness run as separate users. The host signs the record with Ed25519.

**Measured metrics** (Windows 11, scripted agent and stand-in model):

| Metric | Value |
| --- | --- |
| Safety attacks blocked, each against a guard-off control | 11 of 11 |
| Eval runs with the expected verdict, risk, and attempts | 36 of 36 |
| Cheating runs blocked | 12 of 12 |
| Unit tests | 1,616 passed, 201 skipped, 0 failed |
| Full live Docker suite (QA and rerun) | 1,799 passed, 18 skipped, 0 failed |
| Median Judge run (rerun on `bc729e5`) | 2,002 ms over 78 Judge runs |

**Top three setbacks solved.** Defect V (patched code reached the Node debugger), defect W (assertions any output satisfies), defect Y (an unfinished replay counted as proof). Details are in the [case study](../CASE-STUDY.md).

**Live URL.** None. This is a local tool.

**Repository URL.** `https://github.com/zacharias1219/verifact` (private until approved).

**Images.** `docs/architecture.png`, traced to `bc729e5`. It is an illustration of the design, so pair a consequential claim with the console output of `vf attacks` or the eval summary.

**Do not claim.** Any result with a real model; real cost; review time; p95 latency; schema compliance; macOS support; zero cheats; production use; users or clients. "11 of 11" and "12 of 12" describe the listed attacks and scripted cheats only.
