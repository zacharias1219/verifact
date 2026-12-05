# VeriFact (`vf`) - Architecture

## 1. System Topology

```mermaid
flowchart TD
    User["Developer (CLI: vf)"] --> Controller["Host Controller (Node / TypeScript)"]
    Controller --> HostStore["External Host Judge Store (%LOCALAPPDATA%/VeriFact/projects/<id>)"]
    Controller --> KeySeal["Ed25519 Signer (Windows DPAPI / macOS Keychain)"]
    Controller --> Proxy["Host Credential-Injecting Proxy (Allowlisted Model Egress + Spend Cap)"]

    subgraph IsolatedRooms["Ephemeral Rooms (Option A: Hardened Docker Containers / Option B: sbx)"]
        Examiner["Examiner Room (Starting Commit + Task Only -> Drafts Hidden Tests)"]
        Prep["Dependency Prep Room (Starting Lockfiles Only -> Signed Dep Tarball)"]
        Builder["Builder Room (Tracked Copy Only, Proxy Network, Zero Host Mounts)"]
        Judge["Judge Room (--network=none, No Secrets, Unprivileged App User + Root Runner)"]
    end

    Controller -->|"1. git archive HEAD + Secret Scan"| Examiner
    Examiner -->|"2. Human Approval Gate"| HostStore
    Controller -->|"3. Lockfile Archive"| Prep
    Prep -->|"4. SHA-256 Verified Deps"| HostStore
    Controller -->|"5. Tracked Copy + Redacted Retry Hints"| Builder
    Builder <-->|"Allowlisted HTTPS via Host Proxy"| Proxy
    Builder -->|"6. Extracted Patch Diff -> Risk Screen"| Controller
    Controller -->|"7. Starting Commit + Patch + Deps + Host Checks + Hidden Tests"| Judge
    Judge -->|"8. Strict JSON Result + Exact Test Count"| Controller
    Controller -->|"9. Sign & Emit"| Proof["records/<task-id>/ record.json + record.sig + proof.html + proof.md"]
```

## 2. Host Judge Directory & State Layout
Located outside the repository at `%LOCALAPPDATA%\VeriFact\projects\<repo-id>\` (Windows 11) or `~/Library/Application Support/VeriFact/projects/<repo-id>/` (macOS), where `<repo-id>` is `<slug>-<sha256(canonical-repo-path).slice(0,12)>`:
- `policy.json`: Host-owned configuration (risk glob overrides, max attempts `3`, builder timeout `600s`, judge timeout `300s`, spend cap `$2.50`, allowlisted model endpoints, secret-scan SHA-256 fixture exceptions, stale check threshold `20`).
- `keys/`: `judge-ed25519.pub.pem` (public key) and `judge-ed25519.sealed` (DPAPI/Keychain-encrypted private key).
- `checks/`: Visible check definitions copied into the Judge room (immutable to the Builder).
- `hidden-tests/`: Human-approved hidden test suites organized by task or project requirement ID.
- `pending-checks/`: Mistakes-to-Checks candidate checks drafted after 2+ failures, awaiting user approval.
- `deps-cache/`: Content-addressed dependency tarballs (`<ecosystem>-<lockfile-sha256>.tar.gz`) for Node and Python.
- `records/<task-id>/`:
  - `task.json` (approved prompt, starting commit SHA, timestamp)
  - `patch.diff` (vetted patch extracted from Builder room)
  - `record.json` (canonical verdict payload with SHA-256 digests of commit, patch, checks, hidden tests, stdout/stderr, risk, cost, attempts)
  - `record.sig` (detached base64 Ed25519 signature)
  - `judge-logs.json` (Judge output of each judged attempt; host only)
  - `proof.md` and `proof.html` (1-page human verification reports)

Controller modules: `src/controller/` (the `vf run` loop and approval prompts), `src/agents/` (adapter interface, Claude Code image and commands), `src/builder/` (one Builder attempt in a fresh room), `src/git/patch.ts` (the patch is computed on the host from the files copied out), `src/git/apply.ts` (byte-exact apply), `src/proof/`, `src/mistakes/`, `src/records/task-record.ts`.

## 3. Room Driver Contract & Hardening
- **`RoomDriver` Interface (`src/rooms/types.ts`):**
  - `create(opts: RoomCreateOptions): Promise<RoomHandle>`
  - `copyIn(handle: RoomHandle, hostTarOrPath: string, roomDest: string): Promise<void>`
  - `run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult>`
  - `copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void>`
  - `destroy(handle: RoomHandle): Promise<void>`
- **`HardenedContainerDriver` (Primary - Option A):**
  - Uses `docker create` / `docker cp` / `docker start` / `docker exec` / `docker rm -f`.
  - Zero bind mounts (`-v` is forbidden).
  - Security flags: `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit=256`, `--memory=2g`, no `SSH_AUTH_SOCK`, clean `--env` whitelist.
  - **Judge Room:** `--network=none`, two Linux users inside the image (`root` owning `/verifact-judge/hidden` with mode `0700`, and unprivileged `runner_app` owning `/workspace`). A root wrapper executes visible checks and hidden tests, validates the expected test count, and writes a signed nonce + JSON summary to `/verifact-judge/verdict.json`.
  - **Process separation (PR #5 slice 2):** the host broker (`pairHarness`) ends the harness protocol. Loaded code runs in a code host (`runner_app`, 10001), each hidden-test command is its own `docker exec` (`command_app`, 10003, group 10001), and the harness is `judge_harness` (10002). Details and limits are in `SPEC.md` sections 3 and 8.
  - **Builder & Examiner Rooms:** Attached only to an isolated internal bridge or host-gateway routed solely through the Host Credential Proxy (`HTTP_PROXY` / `ANTHROPIC_BASE_URL` pointing to `host.docker.internal:<ephemeral-port>` with a per-run session token).
- **`SbxDriver` (Optional Adapter - Option B):**
  - Implements the same 5 methods over `sbx` CLI (`sbx cp`, no host folder mount, SSH forwarding off, shared skills off, global Locked Down network policy snapshot and restore in a `try/finally` + signal handler).

## 4. Security & Fail-Closed Invariants
1. **No Self-Grading:** Verdict is computed strictly by parsing `verdict.json` exit codes and test counts from the Judge room. Any missing check, count mismatch, timeout, or crash produces `verdict: "could_not_check"`.
2. **Zero Code Execution on Host:** The host controller never executes code, hooks, or tests from the Builder's patch. `vf apply` runs `git apply --check` and `git apply` with hooks disabled, only after the signature and `verdict === "pass"` are verified.
3. **11 Safety Rules -> 11 Deterministic Attack Fixtures:** Located in `src/attacks/`, testing each of the 11 rules in lines 80-103 of the design specification against both an intentionally unguarded mock and the real hardened controller.
   - **Built (PR #6):** `src/attacks/` (one attack per rule, `score.ts` decides), `src/testbed/bench.ts` (throwaway repository, judge store, scripted agent, stand-in model, labelled cleanup; shared with the evals), `src/cli/attacks.ts` (`vf attacks`). A block needs a control in the same run that achieved every signal; a fault or timeout is `error`. The guard-off code is only in these folders, and a test refuses an import of them from the rest of `src/`. Rooms carry `verifact.attacks=<run>`.
   - **Evals:** `evals/` (`scenarios.ts`, `score.ts`, `report.ts`, `run-evals.ts`), run by `npm run evals`, results in `evals/results/`. Rooms carry `verifact.evals=<run>`.
