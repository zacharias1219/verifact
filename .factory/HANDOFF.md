# Rolling Handoff - verifact
- Last Merged PR: None (PR #1 open; QA round 2 defects A and B fixed, awaiting QA final verification)
- Current Branch / Active PR: `feat/pr1-scaffold-host-store-signer` (PR #1: Scaffold, Host Judge Store, Policy Engine & Ed25519 DPAPI/Keychain Signer)

## Delivered in PR #1
- Scaffold: Node >=22 ESM TypeScript, Vitest, ESLint flat config, `tsc` typecheck/build, CI matrix (windows-latest + macos-latest x Node 22/24), `.env.example`, `bin/vf.ts`.
- `src/store/host-store.ts`: base dir `%LOCALAPPDATA%\VeriFact` / `~/Library/Application Support/VeriFact` / absolute `VERIFACT_HOME` (rejected inside any git tree); `<repo-id>` = `<slug>-<sha256(realpath).slice(0,12)>`; fail closed if any store path is lexically or realpath (symlink/junction) inside the repo.
- `src/policy/policy.ts`: frozen defaults (maxAttempts 3, builderTimeoutSec 600, judgeTimeoutSec 300, spendCapUsd 2.5, staleCheckThreshold 20); strict parser.
- `src/crypto/signer.ts` + `key-seal.ts`: Ed25519; sealing modes dpapi, keychain, acl; temp file, owner lockdown, atomic rename; no mode downgrade; no silent key rotation.
- `src/crypto/canonical-json.ts` + `src/records/record-bundle.ts`: canonical JSON (rejects sparse arrays), write-once `records/<task-id>/record.json` + `record.sig`, full verify.
- CLI: `vf init`, `vf verify <task-id>`, `vf doctor`; stubs `prove` (PR #2), `run|apply|list|inspect` (PR #5), `attacks` (PR #6) exit 2.

## QA Round 2 Fixes (each strike 1 of its own defect)
- Defect A (planted `<repo>\git.exe` ran): `src/util/exec.ts` resolves every command to an absolute file using only absolute PATH entries outside the cwd/target repo git tree (empty, `.`, relative segments ignored; not found = fail closed). Children run with cwd = trusted `os.tmpdir()` and `NoDefaultCurrentDirectoryInExePath=1`. `.cmd` shims run via System32 `cmd.exe` with shell-safe args only. CLI marks `ctx.cwd` untrusted for every call.
- Defect B (extra SYSTEM/Administrators/LogonSession ACEs): Windows lockdown sets a protected single-ACE DACL (owner SID, FullControl) via .NET `FileSecurity`, then reads it back with `icacls /save` and fails closed unless SDDL is exactly `D:P..(A;;FA;;;<owner token>)`. The owner token is rendered by .NET for the owner SID, so well-known aliases match (CI runner user is RID 500, shown as `LA`).
- Repro-first: QA holdout tests failed locally before the fix (`spawn UNKNOWN`; 3 ACEs vs 1); added own red tests in `tests/unit/exec.test.ts` and `key-seal.test.ts`.

## Passing Checks (Windows 11, Node 25.9.0 local, 2026-11-28)
- `npm run lint` -> 0 problems; `npm run typecheck` -> 0 errors; `npm run build` -> OK
- `npm test` -> 10 files, 271 passed, 3 skipped (macOS-only); includes QA holdout 113 tests
- Live: planted `git/docker/claude/whoami/icacls/powershell.exe` in repo, flag unset: `vf init` (acl + dpapi) exit 0, `vf doctor` uses real git; no-inherit store key DACL = owner `(F)` only
- `vf doctor` local: all PASS except docker (Docker Desktop engine not running on this PC) -> exit 1

## Known Gaps / Notes for QA
- macOS Keychain path is unit-tested with a mocked `security` CLI only: unverified on Mac awaiting Step 0 proof. macOS CI uses acl mode (CI=true).
- Unlisted files in a record folder are ignored by verify; PR #5 must list `proof.md`/`proof.html` as signed artifacts.
- Linux is unsupported: requires explicit `VERIFACT_HOME` and `VERIFACT_KEY_MODE=acl`.

## Next Slice
- PR #2 `feat/pr2-rooms-proxy-step0-prove` after PR #1 passes QA and merges.
