# Rolling Handoff - verifact
- Last Merged PR: PR #1 (scaffold, host judge store, policy, Ed25519 DPAPI/Keychain signer) at `4a56c5c`
- Current Branch / Active PR: `feat/pr2-rooms-proxy-step0-prove` (PR #2: Room drivers, credential proxy, `vf prove`)

## Delivered in PR #2
- `src/rooms/types.ts`: 5-method `RoomDriver` (create, copyIn, run, copyOut, destroy); roles examiner/prep/builder/judge; env allowlist (no keys, tokens, proxy, or SSH vars from callers).
- `src/rooms/transfer.ts`: room paths absolute POSIX without `..`; host sources and copied-out trees rejected (copy deleted) on any symlink, junction, or special file; copyOut needs a fresh host path.
- `src/rooms/hardened-container-driver.ts`: all docker calls via PR #1 `runCommand`; `--cap-drop=ALL --security-opt=no-new-privileges --pids-limit=256 --memory=2g`, final arg guard rejects mounts, host namespaces, privilege, ports, SSH_AUTH_SOCK. Judge `--network=none`, no egress allowed. Egress rooms: per-room `--internal` network + secret-free relay container (`vf-egress:3128`) whose only target is the host proxy; session token only. Cleanup on failure and on run timeout.
- `src/rooms/sbx-driver.ts`: same contract over `sbx` (no PATH, no `--clone`, `--skills off`, judge `--deny-network`); pre-flight requires `ssh.agentForwardingEnabled false` and a locked-down baseline; policy snapshot/allow/remove/verify with try/finally + SIGINT/SIGTERM. Unverified: sbx not installed; fake CLI tests only.
- `src/proxy/credential-proxy.ts`: loopback-only relay, 256-bit per-room tokens (never for judge). Builder/examiner: model relay with host-injected credential, auth headers stripped. Prep: CONNECT :443 to package allowlist only. Rejects raw IPs, localhost, non-allowlisted hosts, private/loopback/link-local/metadata resolutions (all addresses checked, pinned). Usage metered from JSON and SSE; unmeterable success or spend over `spendCapUsd` = 402 from then on.
- `src/policy/policy.ts`: new optional fields `egressAllowlist` {model, packages} and `priceUsdPerMTok` (default 15/75, a deliberately high estimate; set real list prices).
- `vf prove` (`src/commands/prove.ts`, `step0-proofs.ts`): 7 proofs; verdict `pass` only if all pass, else `could_not_check` + exit 1 (Docker unreachable or non-Linux engine = nothing runs). Always writes signed `records/<prove-id>/record.json` + `record.sig` + `proofs.json` and self-verifies. P3 uses a host-local mock model endpoint and a random canary key (no real key, no spend).

## QA Strike 1 Fixes (defects C, D, E; repro tests in `tests/unit/credential-proxy-defects.test.ts`, red first)
- C: host key only for `POST /v1/messages` and `POST /v1/messages/count_tokens` (simple query allowed); `..`, `%2e`, `\`, `#`, other paths/methods -> 403 locally. count_tokens is not billed.
- D: one model call in flight per proxy; each queued call re-checks spend and cap before forwarding (10 x $1 vs $2.50 cap -> 3 forwarded).
- E: upstream abort/error/premature close, request error, room disconnect, or 600 s idle timeout -> cap trips for status < 400 (402 after) and the room response is ended.
- Low items: docker arg guard normalizes attached/split forms (`-vX`, `-p80:80`, `--env=SSH_AUTH_SOCK`, `--env-file`, `container:` namespaces, split `--security-opt` unconfined); rooms marked destroyed only after teardown succeeds (container and sbx).

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-28)
- `npm run lint` 0 problems; `npm run typecheck` 0 errors; `npm run build` OK
- `npm test` -> 15 files passed, 1 skipped; 469 passed, 4 skipped (3 macOS-only, 1 opt-in live)
- `VF_LIVE_DOCKER=1 npx vitest run tests/integration/prove-live.test.ts` -> 1 passed (7/7 proofs, no leftover containers or networks)
- Built CLI: `vf init` (dpapi) + `vf prove` -> 7/7 pass, exit 0, ~38 s; `vf verify <prove-id>` exit 0

## Known Gaps / Notes for QA
- CI cannot run live proofs (Windows runners use Windows containers, macOS runners have no Docker); run the live test locally.
- QA holdout `vf('prove')` stub assertion changed to `vf('run')` (prove is no longer a stub).
- Real `ANTHROPIC_API_KEY` wiring into the proxy lands with the controller in PR #5.
- macOS Keychain path still mocked only; Linux unsupported.

## Next Slice
- PR #3 `feat/pr3-scanner-risk-offline-deps` after PR #2 passes QA and merges.
