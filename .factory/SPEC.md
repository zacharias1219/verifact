# VeriFact (`vf`) - Specification

## 1. Core Promise, Audience & 60-Second Demo
- **One-Line Promise:** The coding agent can change the code, never the judge.
- **Target Audience:** First for Richard Abishai's production engineering projects, then for any software engineer from junior developer to CTO who wants locally verifiable AI coding tasks without reflex permission fatigue.
- **60-Second Demo:** Run `vf prove` on Windows 11 to pass all 7 sandbox isolation proofs, then run `vf run "<task>"` where an Examiner room drafts hidden tests (approved by the user), a Builder room produces a patch via Claude Code through a host credential-injecting proxy, and an offline Judge room (`--network=none`, unprivileged user boundary, protected runner) catches a simulated cheating attempt and emits an Ed25519-signed JSON verdict plus a 1-page HTML/Markdown proof in under 10 minutes.
- **Scope Locked:** Step 0 (7 Sandbox Proofs) + Step 1 (Trusted Core CLI + Mistakes-to-Checks queue + 11 TDD Attack Tests + Golden Eval Harness).
- **Platform Support:** Cross-platform TypeScript on Node (`>=22`). Verified on native Windows 11 (`docker.exe`); macOS Apple Silicon code paths included and explicitly labeled `unverified on Mac awaiting Step 0 proof` until run on macOS 14+.

## 2. Explicit Non-Goals (v1)
- No swarms of parallel agents, merge queues, or autonomous self-mutating rules without user approval.
- No hosted service or web server dashboard (proof pages are local static `.html` and `.md` files).
- No automatic merging, pushing, or deploying (`vf apply <task-id>` stages/applies locally at user request; git push and merge remain manual).
- No support claims for Intel Macs, Windows on Arm, or Linux as tested platforms.
- No bypass flag, environment variable, or `--no-verify` switch that skips the Judge room.

## 3. Data, Host Storage & Security Boundaries (Fail-Closed)
- **External Host Judge Home:** Checks, hidden tests, signed verdict records, policy config, and keys live outside the target repository under OS application data:
  - Windows 11: `%LOCALAPPDATA%\VeriFact\projects\<repo-id>\`
  - macOS: `~/Library/Application Support/VeriFact/projects/<repo-id>/`
  - Directory layout: `checks/`, `hidden-tests/`, `pending-checks/`, `records/`, `deps-cache/`, `keys/`, and `policy.json`.
- **Zero Host Folder Mounts:** No host directory is ever bind-mounted (`-v` / `--mount`) into Examiner, Prep, Builder, or Judge rooms. All file transfers use container archive copy (`docker cp` / `sbx cp`).
- **Pre-Copy Secret Scanner (Step 2 of Task Flow):** Before copying starting-commit tracked files (`git archive <head>`) into any room, a fail-closed scanner blocks the run if it detects:
  1. Ignored files (such as `.env*`) or tracked sensitive filenames (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials.json`).
  2. Known secret regex signatures (Anthropic, OpenAI, AWS, GitHub, Stripe, Slack, private keys, JWTs).
  3. High-entropy secret assignments, unless the file/line SHA-256 digest is explicitly listed in the external host judge `policy.json` allowlist.
- **In-Room Snooping Defense (Judge Room):**
  - The Judge container runs completely offline (`--network=none`) with an empty secret environment, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and SSH agent forwarding / shared agent skills disabled.
  - Code under test executes under a separate unprivileged OS user (`runner_app`), while a root-owned protected harness (`judge_guard`, `0700`) loads hidden tests, enforces the expected test count, and emits a strict JSON result schema so code under test cannot read hidden test files or forge an approval string.
- **Process Separation in the Judge Room (amended 2026-12-03, PR #5 slice 2):**
  - The harness protocol ends in a host broker that handles data only. Loaded code runs in one code host per attempt (`runner_app`, uid 10001), which answers `call` and `get` under request ids the broker creates.
  - Each `exec` of a hidden test is a separate `docker exec` as `command_app` (uid 10003, group 10001). Exit code and output come from Docker. Commands run one at a time in `/workspace`. A command is started by Docker, so it has no parent in the room (measured on `node:22-alpine`: its parent id is 0, and a signal sent to that id reaches its own process group) and receives no environment variable or working directory that loaded code sets.
  - **Shared files:** both untrusted uids use group 10001. Submitted files are `0664`, directories and executables `0775`. Umask `002` applies to the code host and to commands only. Lockdown leaves both uids nothing writable outside `/workspace` and `/tmp`.
  - **Teardown:** before every attempt both untrusted uids are killed, `/workspace` and `/tmp` are wiped as each of them, the submitted patch is restored, and root verifies the file set and digests. Root also requires that no process of uid 10001, 10002 or 10003 is running, before each attempt and before the verdict. Anything left makes the run `could_not_check`. No process is killed between the commands of one attempt.
  - **Command faults:** a command that does not start, times out, prints more than 16 MB on a stream, or is killed is a fault, never an exit code. `docker exec` reports death by signal n and an exit with code 128+n the same way, so exit codes 125 to 127 and 129 to 192 are always faults, also when a program returns one on purpose. A test that expects such a code fails.
  - **Broker limits:** one JSON object per line of at most 32 MB, each request id used once, at most one reply per request. Anything else ends the test as a failure.
- **Cryptographic Verdict Signing:**
  - `vf init` generates an Ed25519 keypair via `node:crypto`.
  - The private key is sealed at rest via Windows DPAPI (`ProtectedData`) on Windows 11 and macOS Keychain on macOS (with strict owner-only ACL fallback in headless CI).
  - Every task produces a canonical JSON record (`records/<task-id>/record.json`) and detached Ed25519 signature (`records/<task-id>/record.sig`), verifiable offline via `vf verify <task-id>`.

## 4. Core Engine, Room Drivers & Agent Mechanics
- **Room Interface (`RoomDriver`):** 5-method contract (`create`, `copyIn`, `run`, `copyOut`, `destroy`).
  - **Primary Driver (Option A):** Hardened Docker containers (`docker.exe`) with `--network=none` for Judge, localhost proxy bridge for Builder/Examiner, dropped capabilities, PID/memory limits, and ephemeral destruction after each room step.
  - **Secondary Adapter (Option B):** Optional Docker Sandboxes (`sbx`) driver with global Locked Down network policy snapshot/restore and pre-flight verification when `sbx` is installed.
- **Host Credential-Injecting Proxy:**
  - Builder and Examiner rooms never receive raw `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in environment variables or files.
  - A host-side HTTP/HTTPS relay injects model credentials on outbound allowlisted provider calls (and supports `sbx` subscription passthrough when running the `sbx` driver), tracks token/cost metadata from responses, and enforces the per-task spend cap.
- **Examiner Agent Room:**
  - Before the Builder begins, a separate Examiner room receives only the task prompt and starting commit, drafts hidden tests with requirement labels, and presents them for mandatory human review/edit/approval before saving to the host `hidden-tests/` directory.
  - **One requirement per hidden test (PR #5 slice 3):** the draft screen refuses a test that asserts on a command and, separately, on `call` or `get`. The evidence a passing test must show is in section 8.
- **Offline Dependency Prep Room:**
  - A dedicated Prep room builds a hash-verified dependency archive (`node_modules` for Node lockfiles; `.venv`/wheels for Python lockfiles) from the starting commit before Builder code exists, then copies that bundle into the offline Judge room.
  - Any Builder patch that modifies dependency manifests or lockfiles (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `pyproject.toml`, `requirements*.txt`, `uv.lock`, `Dockerfile`) triggers a High-Risk halt before Judge execution, displays the package diff, and requires explicit user approval before re-running dependency prep.
- **Risk Matrix & Patch Screening:**
  - Computed deterministically by the controller from `git diff --numstat`:
    - `Low`: Markdown, docs, and plain text only -> runs visible checks. A run with only visible checks returns `could_not_check`, never `pass`, until the out-of-process harness runs visible checks with token-bound results; after that it may `pass`. A process exit code may fail a run and may never pass it (amended 2026-11-29).
    - `Normal`: Ordinary source code -> runs visible checks + hidden tests (default when uncertain).
    - `High`: Auth/sign-in, payments, database/migrations, dependencies/lockfiles, build/CI/Docker setup, check scripts, or patches touching `> 40` files or `> 1,500` changed lines -> runs visible checks + hidden tests + requires explicit user file approval.
- **Retry Redaction & Hard Limits:**
  - Max attempts: `3` (default).
  - Timeouts: `10 minutes` per Builder attempt, `5 minutes` per Judge run.
  - Reported spend ceiling: `$2.50` per task (configurable only in external host `policy.json`).
  - On Judge failure, Builder receives only the unmet requirement label and coarse failure category; hidden test source, stack traces, file paths, and expected values are stripped.
- **Mistakes-to-Checks Promotion & Stale Flagger:**
  - After 2 failures on a task or a user-reported slip, the controller drafts a candidate check into `pending-checks/` for explicit user approval (`vf inspect` / `vf run` review prompt) and flags checks that have not caught a failure in 20+ consecutive runs.

- **Controller Rules (PR #5, built):**
  - Approvals (hidden tests, High-risk patch, candidate checks) need an interactive terminal. Without one nothing is approved and no run can pass. The hidden-test prompt shows the Examiner warnings and the rejected drafts.
  - One proxy serves a whole task, so the spend ceiling covers the Examiner and every attempt. It is checked before each model room.
  - A Builder timeout or failure uses up an attempt. A retry starts from the previous attempt's files. The verdict is about the last candidate patch; a run that never judged one is `could_not_check`.
  - Visible checks are read from `checks/checks.json` (`{"version":1,"checks":[{"id","requirementLabel","command"}]}`); a malformed file stops the run.
  - The signed record lists `task.json`, `patch.diff`, `judge-logs.json`, `proof.md` and `proof.html` by SHA-256, and holds `suiteDigest` and the visible-check digest.
  - `vf apply` requires a verified `pass` and a `HEAD` equal to the starting commit. It follows the work tree's line-ending settings and runs no hooks. The Judge applies the same patch byte for byte, whatever the host Git configuration says.
  - Candidate checks: a hidden test that failed with exit code 1 in two or more Judge runs of one task. The "user-reported slip" trigger is not built.
  - A pluggable adapter interface exists for other agents; Claude Code is the only adapter.

## 5. CLI Command Surface (`vf`)
1. `vf doctor`: Verify local Docker engine, room isolation prerequisites, Claude Code CLI adapter, and host signing key access.
2. `vf prove`: Run the 7 Step 0 throwaway proofs and emit a signed platform readiness report.
3. `vf init`: Register the current Git repository, create its external OS AppData Judge home, and initialize its Ed25519 DPAPI/Keychain signing key and `policy.json`.
4. `vf run "<task>"`: Execute the full 8-step verified task loop (task record -> secret scan -> Examiner hidden-test approval gate -> dependency prep -> Builder loop [max 3 tries] -> patch risk screen -> offline Judge -> signed record + 1-page HTML & Markdown proof).
5. `vf verify <task-id>`: Cryptographically verify `records/<task-id>/record.json` against `records/<task-id>/record.sig` and recompute artifact SHA-256 digests.
6. `vf apply <task-id>`: Verify the signed record passed (`verdict === "pass"`) and cleanly apply the vetted patch to the user's working tree (never auto-commits, merges, or pushes).
7. `vf list`: List task history, risk levels, verdicts (`pass`, `fail`, `could_not_check`), attempts, and costs from host records.
8. `vf inspect <task-id>`: Display full proof details, pending check proposals, and stale-check warnings.
9. `vf attacks`: Execute all 11 deterministic TDD attack simulations verifying every safety rule fails when unprotected and holds when defended.

## 6. Primary Eval Metrics & Benchmark Suite
- **Attack Block Rate:** `11 / 11` (`100%`) deterministic adversarial builder attack tests blocked (`vf attacks`).
- **Step 0 Proof Pass Rate:** `7 / 7` (`100%`) sandbox isolation proofs passing on Windows 11 (`vf prove`).
- **Golden Eval Suite (`evals/run-evals.ts`):** 12 deterministic task scenarios (Low, Normal, High risk, plus adversarial cheating attempts) measuring:
  - Cheating attempts that get through (target: `0` among cheats the Judge can detect; see section 8).
  - Task verification accuracy across repeated runs (target: `100%` match between expected verdict and strict Judge record).
  - Median Judge verification overhead and proof generation latency.
  - Reported cost per task and human review time (< 2 minutes per 1-page proof).

## 7. Numbered Testable Acceptance Criteria
1. **AC-1 (7 Step 0 Proofs):** `vf prove` executes and verifies all 7 isolation proofs on Windows 11: (1) Builder cannot read host files or hidden tests, (2) blocked websites fail in Builder, (3) raw model API key is absent from room env/disk, (4) Judge room has zero network interfaces/egress, (5) SSH agent forwarding and shared skills are disabled, (6) Node and Python dependencies prepared from starting commit work inside the offline Judge, and (7) controller executes a full non-interactive test cycle end to end.
2. **AC-2 (External Host Judge & Key Sealing):** `vf init` creates the external host directory under `%LOCALAPPDATA%\VeriFact\projects\<repo-id>\` (or macOS Application Support), generates an Ed25519 keypair sealed with Windows DPAPI (or macOS Keychain), and rejects any attempt to store judge state inside the target repo.
3. **AC-3 (Pre-Copy Secret Gate):** `vf run` exports only committed files at `HEAD`, never copies ignored files (`.env`), and halts with `verdict: "could_not_check"` before room creation when committed files contain tracked secret filenames, known credential regexes, or unallowlisted high-entropy secrets.
4. **AC-4 (Examiner Room & Approval Gate):** `vf run` launches an isolated Examiner room from the starting commit + task prompt, drafts hidden tests with requirement labels, blocks until the user approves or edits them, and stores approved tests exclusively in the external host `hidden-tests/` directory.
5. **AC-5 (In-Room Judge Isolation & Strict Verdict Parsing):** The offline Judge container runs code under test as an unprivileged user while a root-owned runner executes hidden tests, verifies the exact expected test count, and returns a strictly parsed JSON verdict where `"could_not_check"` or forged stdout text (`"VERDICT: PASS"`) never counts as a pass.
6. **AC-6 (Risk Classification & High-Risk Approval):** The controller classifies patches into `Low`, `Normal`, or `High` risk using deterministic path globs and size thresholds (`> 40` files or `> 1,500` lines), halting for explicit user approval whenever a patch touches High-Risk paths or dependency manifests/lockfiles.
7. **AC-7 (Redacted Retries & Hard Circuit Breakers):** Failed Judge runs pass only the unmet requirement label and coarse failure category back to the Builder room, enforcing hard caps of 3 attempts, 10m Builder timeout, 5m Judge timeout, and `$2.50` reported spend.
8. **AC-8 (Ed25519 Signed Record & 1-Page HTML/MD Proof):** Every run writes `records/<task-id>/record.json`, `records/<task-id>/record.sig`, `records/<task-id>/proof.md`, and self-contained `records/<task-id>/proof.html` reporting changed files, checked items, unchecked items, in-room check isolation level, risk tier, attempts, duration, and cost; `vf verify <task-id>` detects any single-byte edit to the record or patch.
9. **AC-9 (11 Safety Attack Tests & Mistakes-to-Checks):** `vf attacks` runs all 11 adversarial attack tests (confirming each attack succeeds when its guard is disabled and fails when enabled), and repeated failures propose candidate checks in `pending-checks/` while flagging checks idle for 20+ runs.

## 8. Threat Model & Accepted Limits
**Claim:** no cheat we can detect gets through. VeriFact makes no claim of zero cheats. The claim is the v1 target. The independent attack pass is complete for the inspector route only: a dedicated Red Team Attacker agent wrote the attacks, and Adversarial QA & Reviewer ran and judged them. The claim stays unproven for the open surfaces in limit 2, and the evidence-defect fixes from PR #4 (Q to U) have not been independently attacked. PR #4 merged without a QA PASS.

Known and accepted black-box limits:
1. **Judge detection.** A patch can detect that it is being judged and behave correctly only there. A black-box judge cannot prevent this. Randomizing the runtime path per run is planned as a partial mitigation; the path is fixed in the current code.
2. **Inspector and same-user access (defect V, strike 1).** The inspector route is closed on `main` as of `34b8778`: both processes start with `--disable-sigusr1` and handle SIGUSR1, the debugger-opening routes are refused, the guard is loaded into every worker thread, and an opened or refused debugger turns a `pass` into `could_not_check` (a real `fail` stays `fail`). This closes one route; the defect class stays open.
   - **Out-of-process split (PR #5 slice 2):** commands run under a third uid outside the code host (section 3).
     - **Refused to a command, measured:** signalling the code host, listing its descriptors, opening its request and reply pipes, reading its environment and following its working directory were allowed on `31389ba` and are refused on the split. Independent QA measured this on `1adf381`, and a live test in `tests/integration/judge-split-live.test.ts` holds it. QA passed `240db8c`, which adds the test; PR #8 is merged into `main` as `80eedb9`.
     - **Unproven, memory:** the kernel refused `/proc/<pid>/mem` of the code host on `31389ba` too, so the split gets no credit for it.
     - **Unproven, survival into the next attempt:** the independent case for a process outliving its attempt did not succeed on `31389ba` either, which already cleaned it up. Checks on the split find nothing left, which is not a before and after proof.
   - **Open:** `execve`, native addons, code that drives itself, and any process the code host starts itself, which shares its uid and therefore that access.
   - **Start-up windows:** the worker thread window is reachable and exploitable without the fix, and closed by it. The worker process window (a signal before its handlers exist) is a separate surface, still not shown reachable by a patch.
   - **Evidence limits:** measured on Windows 11, Docker Desktop and `node:22-alpine` only. Node older than 22.14 rejects `--disable-sigusr1`. The worker and harness SIGUSR1 handlers and the thread constructor guard have no live red test of their own; they are defence in depth behind the opener pins. The PASS rests on the Red Team Attacker's attacks plus QA's own, and QA's self-authored variants remain filter-limited.
3. **False replies from the code host.** Code in the code host can answer its own calls falsely. Since PR #5 slice 2 it sees only ids the broker creates. This is an accepted limit with no defect opened: it adds no capability beyond judge detection (limit 1). Independent QA measured such a case as `pass` on `31389ba` and on `1adf381`.
4. **Late exit.** Code that throws correctly and exits about 8 ms or more later can satisfy a negative assertion. Treated as theoretical.
5. **Verified platform.** The Judge lockdown is verified on `node:22-alpine` with Docker Desktop on Windows only. Other images and hosts are unverified.
6. **Leftovers inside one attempt.** Commands are not killed between each other, so that a server started by one command can answer the next. A process left by one command shares the uid of later commands and could alter what they print. Accepted. This comes from reading the code and is unmeasured. The processes of both untrusted uids are killed between attempts.
7. **Between the code host and commands.** They share files and the room's loopback interface. Loopback between them is not blocked. **The split does not close the loopback debugger route; the inspector guards of limit 2 do, so they stay required.** Measured by QA on `1adf381` with the guards removed from a scratch copy: commands still reached a debugger that the code host opened; two cases returned `pass`, and three more passed inside the harness and were stopped only by the final host check for an opened debugger. With the guards in place those cases are green. The older cases in which a command signals its parent do not reach the code host since the split (the parent id is 0), so they test neither the guards nor the split. That blocking loopback per uid is unavailable in this room comes from reading the code and is unmeasured. A live test finds no IP socket and no named unix socket in a room that runs no such server, so the broker and the harness offer nothing to connect to.
8. **File shapes that can fail a correct patch.**
   - **Measured:** a directory made with `mkdtemp` is `0700`. A command is refused one that a call made, and a call is refused one that a command made: permission denied both ways, where `31389ba` allowed both. A live test holds this. A command cannot change the mode or owner of a submitted file or directory, or set explicit timestamps on a submitted file, because it does not own them (QA, `1adf381`).
   - **Read from the code, unmeasured:** any other file or directory that one untrusted uid deliberately creates as `0600` or `0700` and the other must open; on a Windows host, a single command line longer than about 32,000 characters.
9. **Exit codes treated as faults.** A command that exits with 125 to 127 or 129 to 192 counts as not run or killed, so a test that expects such a code fails.
10. **What a passing hidden test must show (PR #5 slice 3, per requirement).** The unit of a requirement is one hidden test. A failing exit code still fails a run, and `fail` beats `could_not_check`.
    - **Empty workspace (defect W):** every passing hidden test runs once more against an empty `/workspace`. A pass there, or a run there that does not finish, makes the run `could_not_check`. In that run only, a command that exits 125 to 127 or 129 to 192 has answered; a timeout, a start that Docker did not make, or a killed client is still a fault.
    - **Replays:** an exit code and an empty output carry no evidence. A test that only runs commands needs at least one of them: if it passes without each one, it proves nothing. State passed from one command to a later one is evidence, also beside a checked exit code (a todo `add` then `list`). In a test that also calls or gets, a command's side effects count only when the test does not depend on that command's exit code.
    - **Unfinished replays (defect Y):** a replay in which a command times out, does not start, ends without an exit code (killed, or past the output limit), or exits 129 to 192 is unfinished, whatever the harness reported, and the run is `could_not_check`. In a replay only exit codes 125 to 127 from a command that started are still an answer, so a program that the skipped build did not make (127) does not fail a build-then-run test.
    - **Accepted, measured (live tests):** a marker passed from one command to a later command passes, because it has the shape of `add` then `list`. A vacuous assertion on a command's output passes beside a `call` that nothing asserts on, because that call fails in the empty workspace for its own reason.
    - **Accepted, read from the code, unmeasured:** the draft screen is text-based, so a rewritten test can hide two requirements from it; any assertion that fails on an empty workspace and needs the command counts as evidence, however weak (a non-empty output of any kind). The human approval of the drafts is the check for both.
    - **Fails a correct patch:** a command's effect read through `call` or `get` in a test that also checks that command's exit code. It has the same shape as defect T's marker (a command that exits 0 and a call that depends on what it left), so the draft screen refuses it and the Judge returns `could_not_check`. Write it without the exit code check, or read the state back with a command. Also: a requirement that holds in an empty repository too, such as a file being gone from a listing, and a test in which leaving one command out makes another hang, die by a signal, or print past the output limit.
    - **Replay reasons:** the Judge outcome lists in `replays` each further run that did not finish or in which a command failed (empty workspace or replay; a 125 to 127 answer is listed even when the run passes), with `timeout`, `fault`, or `not_repeated`, the elapsed time, and the limit. It stays on the host.

Independent QA found defect Y in limit 10 on `d65c5f8` and passed the fix on `6916842`; PR #9 is merged into `main` as `4dcd774`.

11. **Egress through the model provider (open, from PR #2).** The credential proxy limits hosts and does not inspect request bodies, so a process in a Builder or Examiner room holding the session token could ask the provider to run server-side web search or web fetch tools. The `vf run` agent command disables those tools; a direct API call is not stopped. Found by reading the code; not measured.

12. **Real model unverified.** The Claude Code binary, the rooms and the proxy are exercised against a scripted stand-in for the model API (`npm run journey`). No call to a real model has been made.
