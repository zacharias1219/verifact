# Rolling Handoff - verifact
- Last Merged PR: None (PR #1 open, awaiting Adversarial QA & Reviewer audit)
- Current Branch / Active PR: `feat/pr1-scaffold-host-store-signer` (PR #1: Scaffold, Host Judge Store, Policy Engine & Ed25519 DPAPI/Keychain Signer)

## Delivered in PR #1
- Scaffold: Node >=22 ESM TypeScript, Vitest, ESLint flat config, `tsc` typecheck/build, CI matrix (windows-latest + macos-latest x Node 22/24), `.env.example`, `bin/vf.ts`.
- `src/store/host-store.ts`: base dir `%LOCALAPPDATA%\VeriFact` / `~/Library/Application Support/VeriFact` / absolute `VERIFACT_HOME` (rejected inside any git tree); `<repo-id>` = `<slug>-<sha256(realpath).slice(0,12)>`; fail closed if any store path is lexically or realpath (symlink/junction) inside the repo; checks re-run after each mkdir.
- `src/policy/policy.ts`: frozen defaults (maxAttempts 3, builderTimeoutSec 600, judgeTimeoutSec 300, spendCapUsd 2.5, staleCheckThreshold 20); strict parser rejects unknown/missing/out-of-range fields.
- `src/crypto/signer.ts` + `key-seal.ts`: Ed25519 via `node:crypto`; sealing modes dpapi (PowerShell ProtectedData CurrentUser, data via stdin, entropy bound to repo-id), keychain (AES-256-GCM, wrap key stored via `security -i` stdin), acl (0600 / single-SID DACL via icacls). Envelope mode must match configured mode (no downgrade). Keys never rotate silently; mismatched pair fails closed.
- `src/crypto/canonical-json.ts` + `src/records/record-bundle.ts`: canonical JSON, write-once `records/<task-id>/record.json` + detached `record.sig`; verify checks signature, canonical form, schema, task id binding, key id, safe artifact names, artifact SHA-256.
- CLI: `vf init`, `vf verify <task-id>`, `vf doctor`; stubs `prove` (PR #2), `run|apply|list|inspect` (PR #5), `attacks` (PR #6) exit 2.

## Passing Checks (Windows 11, Node 25.9.0 local, 2026-11-27)
- `npm run lint` -> 0 problems
- `npm run typecheck` -> 0 errors
- `npm test` -> 7 files, 132 passed, 1 skipped (macOS-only test)
- `npm run build` -> OK; `node dist/bin/vf.js --help` -> exit 0
- Live smoke: `vf init` in temp repo -> DPAPI sealed key, icacls shows owner-only `(F)`; `vf verify t-001` (missing) -> exit 1; `vf prove` -> exit 2
- `vf doctor` local: all PASS except docker (Docker Desktop engine not running on this PC) -> exit 1

## Known Gaps / Notes for QA
- macOS Keychain path is unit-tested with a mocked `security` CLI only: unverified on Mac awaiting Step 0 proof. macOS CI uses acl mode (CI=true).
- Record layout follows ARCHITECTURE.md (`records/<task-id>/record.json`), not SPEC flat `<task-id>.record.json` naming.
- Linux is unsupported: requires explicit `VERIFACT_HOME` and `VERIFACT_KEY_MODE=acl`.

## Next Slice
- PR #2 `feat/pr2-rooms-proxy-step0-prove` after PR #1 passes QA and merges.
