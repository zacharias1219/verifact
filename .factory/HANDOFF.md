# Rolling Handoff - verifact
- Last Merged PR: None (PR #1 open; QA Strike 1 fixed, awaiting QA re-verification)
- Current Branch / Active PR: `feat/pr1-scaffold-host-store-signer` (PR #1: Scaffold, Host Judge Store, Policy Engine & Ed25519 DPAPI/Keychain Signer)

## Delivered in PR #1
- Scaffold: Node >=22 ESM TypeScript, Vitest, ESLint flat config, `tsc` typecheck/build, CI matrix (windows-latest + macos-latest x Node 22/24), `.env.example`, `bin/vf.ts`.
- `src/store/host-store.ts`: base dir `%LOCALAPPDATA%\VeriFact` / `~/Library/Application Support/VeriFact` / absolute `VERIFACT_HOME` (rejected inside any git tree); `<repo-id>` = `<slug>-<sha256(realpath).slice(0,12)>`; fail closed if any store path is lexically or realpath (symlink/junction) inside the repo; checks re-run after each mkdir.
- `src/policy/policy.ts`: frozen defaults (maxAttempts 3, builderTimeoutSec 600, judgeTimeoutSec 300, spendCapUsd 2.5, staleCheckThreshold 20); strict parser rejects unknown/missing/out-of-range fields.
- `src/crypto/signer.ts` + `key-seal.ts`: Ed25519 via `node:crypto`; sealing modes dpapi (PowerShell ProtectedData CurrentUser, data via stdin, entropy bound to repo-id), keychain (AES-256-GCM, wrap key stored via `security -i` stdin), acl (0600 / single-SID DACL via icacls). Envelope mode must match configured mode (no downgrade). Keys never rotate silently; mismatched pair fails closed.
- `src/crypto/canonical-json.ts` + `src/records/record-bundle.ts`: canonical JSON, write-once `records/<task-id>/record.json` + detached `record.sig`; verify checks signature, canonical form, schema, task id binding, key id, safe artifact names, artifact SHA-256.
- CLI: `vf init`, `vf verify <task-id>`, `vf doctor`; stubs `prove` (PR #2), `run|apply|list|inspect` (PR #5), `attacks` (PR #6) exit 2.

## Strike 1 Fix (QA defect: sparse arrays in canonical JSON)
- Repro-first: added failing tests for `canonicalize([1,,3])` and `writeSignedRecord` with a sparse payload; both failed before the fix.
- `canonical-json.ts` iterates indices and throws `TypeError` on holes; `writeSignedRecord` now serializes and signs before any disk write (no half-written bundle).
- Hardening: `whoami.exe`, `icacls.exe`, `WindowsPowerShell\v1.0\powershell.exe` resolved from `%SystemRoot%\System32`; sealed key written to temp file, locked down, atomically renamed, temp removed on failure.
- SPEC.md file names aligned to ARCHITECTURE.md `records/<task-id>/...` (Chief ruling).

## Passing Checks (Windows 11, Node 25.9.0 local, 2026-11-28)
- `npm run lint` -> 0 problems; `npm run typecheck` -> 0 errors
- `npm test` -> 8 files, 142 passed, 1 skipped (macOS-only test)
- `npm run build` -> OK
- Git Bash (Git `whoami` first on PATH): `VERIFACT_KEY_MODE=acl vf init` -> exit 0, icacls owner-only `(F)`, no temp file left
- `vf doctor` local: all PASS except docker (Docker Desktop engine not running on this PC) -> exit 1

## Known Gaps / Notes for QA
- macOS Keychain path is unit-tested with a mocked `security` CLI only: unverified on Mac awaiting Step 0 proof. macOS CI uses acl mode (CI=true).
- Unlisted files in a record folder are ignored by verify; PR #5 must list `proof.md`/`proof.html` as signed artifacts (QA note 3).
- Linux is unsupported: requires explicit `VERIFACT_HOME` and `VERIFACT_KEY_MODE=acl`.

## Next Slice
- PR #2 `feat/pr2-rooms-proxy-step0-prove` after PR #1 passes QA and merges.
