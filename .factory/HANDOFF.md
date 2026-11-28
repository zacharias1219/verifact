# Rolling Handoff - verifact
- Last Merged PR: PR #2 (room drivers, credential proxy, `vf prove`) at `735e66c`
- Current Branch / Active PR: `feat/pr3-scanner-risk-offline-deps` (PR #3: pre-copy secret scanner, risk classifier, offline dependency prep)

## Delivered in PR #3
- `src/git/snapshot.ts` `exportCommit`: resolves `ref` to a full commit (`rev-parse --verify --end-of-options`, strict ref regex), reads raw blobs via `git ls-tree -r -z` + `git cat-file --batch` (not `git archive`, whose attribute smudge filters can run repo-configured commands on the host). Only committed files; no `.git`, untracked, or ignored files. Symlinks, submodules, unsafe or colliding paths fail closed. Returns files + deterministic tar SHA-256.
- `src/util/tar.ts`: deterministic ustar/pax writer and validating reader (files and dirs only; rejects links, devices, `..`, absolute, drive, Windows-reserved names, case collisions, bad checksums, truncation). `runCommand` gained `binary: true` -> `stdoutBytes`.
- `src/scanner/secret-scanner.ts` + `precopy-gate.ts` (AC-3): sensitive filenames (`.env*` except example/sample/template, `*.pem|key|p12|pfx`, `id_rsa*`-style keys, `credentials.json`, `.npmrc`/`.pypirc` with tokens), signatures (Anthropic, OpenAI, AWS, GitHub, Stripe live, Slack, PEM private keys, JWT, bearer), high-entropy secret assignments; binaries scanned; >50 MB or unreadable = finding. Findings are `{path, line, ruleId, digest}` only; digest = sha256(rule, path, value); `policy.json` `secretScanAllowlist` suppresses exact digests. Any finding -> `could_not_check` and the export is deleted.
- `src/risk/risk-classifier.ts` (AC-6): git diff parser (renames, copies, C-quoted paths, binary, modes, hunk counting; unparseable -> High). High on old OR new path: deps/lockfiles, build/CI/Docker/scripts/configs, checks/hidden-tests/.factory/.git/.githooks, auth/crypto/proxy/payments/db/sql, binary, symlink or exec modes, > 40 files or > 1,500 lines, `policy.json` `riskHighGlobs` (escalate only). Low only when every path is docs/text. `dependencyChanges` summary for the gate.
- `src/deps/dependency-prep.ts`: plans npm (`package.json` + `package-lock.json`) and pip (`requirements.txt`); pnpm/yarn/bun, uv/poetry/Pipfile, and unpinned manifests are unsupported (fail closed). Key `<eco>-<sha256(image, install cmd, manifest digests)>`; cache `deps-cache/<key>.tar.gz` + `.sha256` (tamper = throw). Prep room gets manifests only; `npm ci --ignore-scripts --no-bin-links`, `pip --only-binary=:all: --target`. `injectPreparedDependencies` re-verifies then copies to `<workspace>/node_modules` or `/vf-python`. `evaluateDependencyGate`: pending until approval names the exact package-diff digest.

## QA Strike 1 Fixes (defects F, G, H + low item; repro tests in `tests/unit/pr3-defects.test.ts`, red first)
- F: `requirements.txt` accepts only blank, `#` comments, and `name[extras]==version`; any `-` option, `@`, `://`, marker, continuation, or unpinned line -> unsupported before any room (line numbers only, never the line).
- G: approval digest = sha256 over the full raw diff (headers, modes, hunks, binary patch data) of every dependency file (`RiskResult.dependencyDigest`); 500-line lists are display only with `truncated`; binary lockfile diff without patch data is never approvable.
- H: UTF-16LE/BE decoded (BOM or alternating NULs); keyword names may equal or start with the keyword (`password`, `apiKey`, `secretKey`); values may contain symbols (same entropy test).
- Low: gitlink mode `160000` and paths with backslashes or control characters -> High; backslashes treated as separators for path rules.

## Passing Checks (Windows 11, Node 25.9.0, Docker Desktop 29.9.3 linux, 2026-11-28)
- `npm run lint` 0 problems; `npm run typecheck` 0 errors; `npm run build` OK
- `npm test` -> 22 files passed, 2 skipped; 875 passed, 5 skipped (3 macOS-only, 2 opt-in live)
- `VF_LIVE_DOCKER=1 npx vitest run` -> 24 files; 877 passed, 3 skipped (macOS-only); 0 leftover containers/networks

## Known Gaps / Notes for QA
- Not wired into a command yet: `vf run` (PR #5) calls the pre-copy gate, prep, classifier, and dependency gate.
- Images still pulled by tag; sbx and macOS Keychain still fake/mocked only; real Anthropic traffic in PR #5.

## Next Slice
- PR #4 `feat/pr4-examiner-judge-verdict` after PR #3 passes QA and merges.
