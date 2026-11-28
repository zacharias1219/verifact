# Rolling Handoff - verifact
- Last Merged PR: PR #3 (pre-copy secret scanner, risk classifier, offline dependency prep) at `6d59c56`
- Current Branch / Active PR: `feat/pr4-examiner-judge-verdict` (PR #4: Examiner room, offline multi-user Judge, strict verdict parser)

## Delivered in PR #4
- `src/examiner/examiner-room.ts` (AC-4): `draftHiddenTests` needs a pre-copy gate `ok` snapshot; examiner room (proxy token, egress via relay) gets only `/workspace` (snapshot) and `/verifact-task/task.md`; runs a pluggable `ExaminerAdapter` (`MockExaminerAdapter`; `ClaudeCodeExaminerAdapter` = `claude -p ... --output-format json --allowedTools Read,Grep,Glob`, unverified live); strict `validateDrafts`; room destroyed and token revoked in `finally`. Drafts stay in memory.
- Human Approval Gate: `commitApprovedHiddenTests` requires an explicit `approve` / `approve_with_edits` / `reject`; writes once to `hidden-tests/<task-id>/` (`suite.json` with expectedCount, per-file SHA-256, suiteDigest); `loadApprovedSuite` fails closed on tamper, missing, or extra files.
- `src/judge/judge-room.ts` (AC-5): patch applied on host with `git apply` (fail = could_not_check, no room). One tar via new `copyInTar` (`docker cp -a -`) sets `/verifact-judge` 0700 root (nonce 0600, guard, manifest, hidden tests 0600), `/workspace` owned by runner_app 10001, host `checks/` overlaid as root-owned `/workspace/.verifact-checks` after the patch. Root has no CAP_SETUID under cap-drop ALL, so the host runs each check as `docker exec -u 10001:10001`; `judge_guard` (root) stages one hidden test at a time in an unlistable 0711 dir, records results (hidden only after staging), and writes `verdict.json` 0600 with the nonce. `kill -9 -1` as runner_app after every check. Room always destroyed.
- `src/judge/verdict-parser.ts`: only verdict.json; exact schema and keys, constant-time nonce, expected and executed counts, total > 0; pass / fail / could_not_check. `src/judge/retry-redactor.ts`: unmet requirementLabel + `assertion_failed` (exit 1) / `exit_nonzero` / `timeout` only.
- Infra: tar entries carry uid/gid and dir modes; `runCommand` accepts Buffer stdin; `RoomRunOptions.keepOnTimeout`.
- Scanner: plain public http(s) URLs (no userinfo, query, or fragment) are not high-entropy findings.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-28)
- `npm run lint` 0 problems; `npm run typecheck` 0 errors; `npm run build` OK
- `npm test` -> 27 files passed, 3 skipped; 1175 passed, 7 skipped (3 macOS-only, 4 opt-in live)
- `VF_LIVE_DOCKER=1 npx vitest run` -> 30 files; 1179 passed, 3 skipped (macOS-only); 0 leftover containers/networks
- Live judge: runner_app denied nonce, `/verifact-judge` listing, hidden sources, verdict write, staging listing, and checks rewrite (EACCES); `/verifact-judge 700 0:0`, verdict `600 0:0`, `/workspace 755 10001:10001`, network none; detached leftover process killed; forged "VERDICT: PASS" run = fail.

## Known Gaps / Notes for QA
- Judge image must provide `node` (guard runs on node); Python tests use the node image plus prepared `/vf-python` only if python exists in the image (PR #5 image work).
- Claude Code examiner adapter tested only with fixture outputs; live use needs an image with Claude Code (PR #5).
- Images still pulled by tag; sbx and macOS Keychain still fake/mocked only.

## Next Slice
- PR #5 `feat/pr5-controller-proof-mistakes` after PR #4 passes QA and merges.
