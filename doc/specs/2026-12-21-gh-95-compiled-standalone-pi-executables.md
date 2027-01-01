# Support Compiled Standalone Pi Executables Without Node

> **Superseded by:** [jjuraszek/pi-cohort#98](https://github.com/jjuraszek/pi-cohort/pull/98) - Design > Architecture, responsibilities, and data flow (Compiled Bun preflight probe)
**Ticket:** #95
**Date:** 2026-12-21
**Goal:** Support compiled standalone Bun-based Pi executables (verified on Pi-Bolt; compatible with Bun-compiled Pi binaries supporting `BUN_BE_BUN` interpreter mode) across foreground, background/resume, external child host, session migration, HTML export, backend reload, and doctor without requiring Node on `PATH`, while preserving Node CLI and SDK pinning and fail-closed safety.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** doc/specs/2026-10-11-gh-19-inherit-parent-node-pi.md, runtime identity and launch assumptions for standalone hosts

## Problem

`pi-cohort` pins the parent host's runtime so child Pi processes inherit the same installation rather than whatever `pi` happens to sit on `PATH`. Today that runtime model (`PiRuntimeIdentity` in `src/runs/shared/pi-spawn.ts`) only represents a Node triple (`nodeExecPath`, `piEntryPath`, `piPackageRoot`). Under a compiled standalone Pi executable such as Pi-Bolt (or upstream Pi's `bun build --compile` binary):

- `capturePiRuntime` fails because `process.execPath` is the compiled Pi binary and there is no on-disk JS entry script, causing `doctor` to report `runtime capture: failed` and `async support: unavailable`.
- `async-execution.ts` (`isAsyncAvailable`, `spawnRunner`) and `child-host-controller.ts` (`childHostCommand`) require an on-disk `jiti` CLI resolved from `piPackageRoot`, and `jiti-cli.ts` eagerly aliases `@earendil-works/pi-coding-agent` to `piPackageRoot/dist/index.js`.
- `subagent-runner.ts` dynamically imports `@earendil-works/pi-coding-agent` for `migrateSessionEntries` and loads `dist/core/export-html/index.js` from `piPackageRoot` for `share: true`.
- `README.md` explicitly states that single-file Pi binaries and non-Node `process.execPath` hosts are unsupported.

Verified codebase and live-host findings:

- **Held (`src/runs/shared/pi-spawn.ts:6-10,65-128`, `src/runs/shared/jiti-cli.ts:24-69`, `src/runs/background/async-execution.ts:159-163,213-242`, `src/execution-backend/child-host-controller.ts:48-52,155-164`, `src/runs/background/subagent-runner.ts:211-245,672-685,2959-2974`, `src/runs/foreground/execution.ts:606`, `src/runs/background/async-resume.ts:322`, `src/extension/doctor.ts:187-196`, `README.md:44`):** Runtime capture, detached runner and child-host launchers, session migration, HTML export, spawn errors, resume equality, doctor output, and README all assume the Node triple.
- **Held (`src/execution-backend/reload.ts:184-198`, `src/execution-backend/child-host-runtime.ts`, `package.json`):** Backend reload already uses package-owned `jiti` (`dependencies.jiti`) in-process; `child-host-runtime.ts` has zero external runtime imports; upstream Pi's compiled binary and Pi-Bolt are both built with `bun build --compile`.
- **Held (live read-only probes on local Pi-Bolt 1.6.0 / Pi 1.10.0 at `~/.pi-bolt/pi-bolt-darwin-arm64/` with `env -i PATH=/usr/bin:/bin`):** `BUN_BE_BUN=1 .../pi-bin probe.ts` exits 0 and runs TypeScript natively (Bun 1.4.3), including with `BUN_INTERNAL_STATIC_HEAP_AT_LINKED_ADDRESS=1` set and through the macOS `pi` launcher; inside a Pi-Bolt extension, `process.execPath` is `.../pi-bin`, `process.argv[1]` is `/$bunfs/root/pi`, `process.versions.bun` is `"1.4.3"`, and `getPackageDir()` is `.../pi-bolt-darwin-arm64`; `.../pi-bin --export <session.jsonl> <out.html>` exits 0 and writes valid HTML (288 KB) without Node; local-path `.../pi-bin install <worktree>` exits 0 without Node.
- **Corrected (Pi-Bolt local layout vs ticket trace):** Ticket #95 noted Pi-Bolt was not installed locally and assumed no on-disk Pi `package.json` exists. Local Pi-Bolt 1.6.0 stages a `package.json` (`name: "@earendil-works/pi-coding-agent"`, `bin.pi: "dist/bundle/cli.js"`) beside `pi-bin` while `dist/bundle/cli.js` does not exist on disk. Compiled detection therefore keys on positive Bun-compiled signals (`process.versions.bun` plus Bun's virtual entrypoint `/$bunfs/`, `~BUN`, or `%7EBUN`) rather than manifest absence or failed Node lookups, and tests cover both staged-manifest and manifest-less compiled layouts.
- **Corrected (`typebox/compile` detached dependency vs Pi host-provided package check):** `src/runs/shared/structured-output.ts:4` statically imports `Compile` from `"typebox/compile"` (reachable from `src/runs/background/subagent-runner.ts:58`), while `test/unit/package-manifest.test.ts:78-83` and Pi's `core/resource-loader.js:18-55` (in both stock Pi 1.10.0 and Pi-Bolt 1.6.0) require `typebox` to stay an optional peer dependency and warn at startup if `typebox` sits in `dependencies` (commit `9a625ad21a5b18b6a41919fb4cdc125cea8bdc1f`). Under `BUN_BE_BUN=1` outside Pi-Bolt's virtual-module loader with `bun install --omit=peer`, `typebox` is absent from disk. Switching `structured-output.ts` to `ajv` v8 with format support (`ajv-formats`) and full dialect parity as regular dependencies (not in Pi's `HOST_PROVIDED_EXTENSION_PACKAGES`) eliminates the startup crash without triggering Pi's warning, while `src/extension/schemas.ts` stays in-process on host-provided `typebox`.
- **Corrected (compiled-host boundary):** `BUN_BE_BUN=1` native TypeScript execution is verified locally on Pi-Bolt 1.6.0 (Bun 1.4.3). Upstream Pi's `build:binary` also builds via `bun build --compile`, but upstream `package-manager.js` defaults to `npm` unless `settings.npmCommand` is configured to a Node-free package manager, and no upstream compiled binary was probed locally; helper launches therefore verify `BUN_BE_BUN` interpreter mode before spawning. Non-Bun non-Node hosts (such as Node SEA) fail closed.
- **Not checked prior to implementation:** Clean-profile packed/registry install of `pi-cohort` under Pi-Bolt with `PATH=/usr/bin:/bin`, and live credentialed child runs against both `pi` and `pi-bolt` across `pi-gauntlet` usage patterns. Both are verified during implementation.
- **Verified prior delivery:** none (no existing PRs or commits deliver #95; all nine ticket acceptance rows are in scope).

Framing: kept

## Acceptance criteria

Ticket #95, Acceptance Criteria, rows verbatim:

- [ ] Given a parent session whose host runtime is a compiled standalone Pi executable (where `process.execPath` is the Pi executable rather than Node and no on-disk `@earendil-works/pi-coding-agent` package directory exists), foreground single, parallel, and sequential-chain `subagent` dispatches launch children using that parent executable directly rather than another `pi` on `PATH`, and return normal child results.
  in-scope
- [ ] Given the same compiled Pi host whose recorded executable is renamed or removed before dispatch while a different `pi` exists on `PATH`, dispatch returns an explicit launch error and starts no other `pi` from `PATH`.
  in-scope
- [ ] Given a compiled Pi host with no `node` binary on `PATH` (or an incompatible Node version on `PATH`), detached background runs (`async: true`) and background resume (`async-resume`) start and complete using the recorded compiled runtime identity without requiring an on-disk Pi package root or resolving `@earendil-works/pi-coding-agent/dist/index.js` from disk (`src/runs/background/async-execution.ts`, `src/runs/shared/jiti-cli.ts`).
  in-scope
- [ ] Given a compiled Pi host with no `node` binary on `PATH` (or an incompatible Node version on `PATH`), external execution-backend child hosts start and complete using the recorded compiled runtime identity without resolving `jiti` from an on-disk Pi package root (`src/execution-backend/child-host-controller.ts`, `src/runs/shared/jiti-cli.ts`).
  in-scope
- [ ] Given a compiled Pi host with no on-disk Pi package directory, background forked-session migration completes without requiring an on-disk Pi alias, and `share: true` exports the session HTML without reading `dist/core/export-html/index.js` from disk (`src/runs/background/subagent-runner.ts`).
  in-scope
- [ ] `doctor` (`src/extension/doctor.ts`) reports the compiled Pi runtime identity with no capture failure when running under a compiled standalone Pi executable.
  in-scope
- [ ] Installing `pi-cohort`, starting a session with `subagent` registered, and reloading an execution backend (`src/execution-backend/reload.ts`) succeed under a compiled standalone Pi host with no `node` binary on `PATH` and without silently invoking a `PATH` `node` binary; `package.json` runtime metadata accurately reflects both Node-hosted Pi (`>=20`) and compiled Pi hosts.
  in-scope
- [ ] Stock Node CLI hosts (#19) and SDK-hosted Node sessions (#22) keep their parent-runtime pinning and fail-closed behavior when the recorded Node or Pi entry is removed.
  in-scope
- [ ] `README.md` replaces the statement that single-file Pi binaries and non-Node `process.execPath` hosts are unsupported with the supported runtime contract for compiled Pi executables and Node-hosted Pi.
  in-scope

## Legs

### Leg: jjuraszek/pi-cohort
branch: compiled-pi-executables
contract:
- home: .worktrees/<name>
- create: git worktree add <home> -b <branch>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: env -u PI_CODING_AGENT_DIR npm run test:all
Rules: AGENTS.md
Rules: AGENTS.core.md
Rules: doc/observability.md
Rules: doc/agents-and-chains.md
Rules: .agents/skills/release/SKILL.md
Rules: README.md
Rules: CHANGELOG.md
Rules: doc/handoff-template.md
Rules: .pi/gauntlet.md
Rules: root only - paths unresolved
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6, AC 7, AC 8, AC 9
design: Owns all changes in `src/runs/shared/pi-spawn.ts`, `src/runs/shared/jiti-cli.ts`, `src/runs/shared/structured-output.ts`, `src/runs/background/async-execution.ts`, `src/runs/background/async-resume.ts`, `src/runs/background/subagent-runner.ts`, `src/runs/foreground/execution.ts`, `src/runs/foreground/subagent-executor.ts`, `src/execution-backend/child-host-controller.ts`, `src/execution-backend/child-host-runtime.ts`, `src/extension/doctor.ts`, `package.json`, `package-lock.json`, `README.md`, `test/support/mock-pi.ts`, and unit/integration tests under `test/unit/` and `test/integration/`.

## Design

### Architecture, responsibilities, and data flow

1. **Discriminated runtime identity (`src/runs/shared/pi-spawn.ts`) and helper launch resolution (`src/runs/shared/jiti-cli.ts`):**
   - Replace the single-shape `PiRuntimeIdentity` with a discriminated union whose canonical in-memory and newly persisted forms are tagged:
     - `NodePiRuntimeIdentity`: `{ readonly kind: "node"; readonly nodeExecPath: string; readonly piEntryPath: string; readonly piPackageRoot: string }`
     - `BunBinaryPiRuntimeIdentity`: `{ readonly kind: "bun-binary"; readonly execPath: string }`
   - `capturePiRuntime(deps)` adds optional `bunVersion?: string` (default `process.versions.bun`) and `nodeVersion?: string` (default `!bunVersion ? process.versions.node : undefined`). Precedence:
     1. **Compiled Bun branch:** Triggered when `bunVersion` is a non-empty string and `argv1` matches a rooted Bun virtual entrypoint with a non-empty path after the virtual root (`/^\/\$bunfs\/.+/`, `/^[A-Za-z]:[/\\](?:~BUN|%7EBUN)[/\\].+/i`, or `/^\/(?:~BUN|%7EBUN)\/.+/i`, never arbitrary substrings). Canonicalize `execPath` and enforce `checkAvailability(execPath, true)` (existing regular file and `fs.constants.X_OK`). If `installRoot` is provided and `<installRoot>/package.json` exists, parse it and require `name === "@earendil-works/pi-coding-agent"` (rejecting foreign compiled Bun binaries while permitting manifest-less compiled Pi binaries). Once in this branch, return `{ kind: "bun-binary", execPath }` or throw `PiRuntimeLaunchError` directly without ever falling through into Branch 2. Note that when no sibling `package.json` exists, the Bun virtual root alone cannot authenticate a manifest-less foreign Bun-compiled binary as Pi.
     2. **Node CLI and SDK branches:** Require actual Node runtime eligibility (a non-empty `nodeVersion` with no compiled-Bun identity) before attempting CLI or SDK resolution, so an unsupported non-Node, non-Bun executable (such as Node SEA or an arbitrary binary) fails closed even when passed a valid `@earendil-works/pi-coding-agent` `installRoot`. Preserve the existing `argv[1]` -> `owningPackageRoot` CLI resolution and verified `installRoot` -> `bin` SDK fallback unchanged, emitting canonical `{ kind: "node", ... }`. Never fall back to `PATH`.
   - `parsePiRuntime(value, source)` normalizes persisted inputs at boundaries (`status.json`, `result.json`, nested-origin records):
     - When `kind === "bun-binary"`: require a non-empty absolute `execPath` (`path.isAbsolute`) and reject mixed Node fields (`nodeExecPath`, `piEntryPath`, `piPackageRoot`).
     - When `kind === "node"` or `kind` is omitted (backwards compatibility for legacy persisted 3-field records): require non-empty absolute `nodeExecPath`, `piEntryPath`, `piPackageRoot`, reject mixed `execPath`, and return the canonical tagged `{ kind: "node", ... }` shape.
     - Reject any unrecognized `kind` value.
   - `getPiSpawnCommand(args, runtime)` enforces `checkAvailability(runtime.execPath, true)` (regular file + `X_OK`) and returns `{ command: runtime.execPath, args }` for `"bun-binary"`, and keeps existing Node `checkAvailability` + `owningPackageRoot` validation returning `{ command: runtime.nodeExecPath, args: [runtime.piEntryPath, ...args] }` for `"node"`.
   - Export pure helpers from `src/runs/shared/pi-spawn.ts`:
     - `piRuntimeEquals(a, b)`: compares discriminated runtime identities accurately across `"node"` and `"bun-binary"` variants.
     - `formatPiRuntimeTarget(runtime)`: renders `compiled Pi executable ${runtime.execPath}` for `"bun-binary"` and `${runtime.nodeExecPath} ${runtime.piEntryPath}` for `"node"`.
   - Place the I/O-bearing helper launcher `getHelperScriptCommand(scriptPath, args, runtime, options?)` in `src/runs/shared/jiti-cli.ts` (preserving the strict one-way dependency `jiti-cli.ts -> pi-spawn.ts` and keeping Node `HOST_ALIASED_SPECIFIERS` / `resolveHostModuleAliases` intact), with `options?: { aliases?: boolean; ensureJiti?: (piPackageRoot: string) => string | undefined; hostAliases?: (piPackageRoot: string) => Record<string, string>; verifyBunInterpreter?: (execPath: string) => void }`:
     - **Preflight both variants first:** Call `getPiSpawnCommand([], runtime)` before resolving helpers, publishing runner config, or launching either helper so a removed/tampered Node executable, Node Pi entry, or compiled executable always fails closed with `PiRuntimeLaunchError` and spawns nothing.
     - **Compiled Bun (`"bun-binary"`):** Run a bounded, cached-per-`execPath` interpreter-mode preflight check (`BUN_BE_BUN=1 <execPath> --eval "process.stdout.write('pi-cohort-bun:' + (process.versions.bun ?? ''))"` via direct argv array with a short bounded timeout, e.g. 5s, requiring exit 0 and stdout matching `^pi-cohort-bun:\d+\.\d+\.\d+`; overridable via `options.verifyBunInterpreter` for tests). Throw `PiRuntimeLaunchError` if the binary ignores `BUN_BE_BUN` (including a Pi CLI that exits 0 on `--version` with bare semver or prints an unknown-option error on `--eval`), preventing it from booting Pi with helper script paths as a prompt. Return `{ command: runtime.execPath, args: [scriptPath, ...args], env: { BUN_BE_BUN: "1" } }`.
     - **Node (`"node"`):** Resolve `jiti` via `(options?.ensureJiti ?? ensureJitiCliPath)(runtime.piPackageRoot)`, preserving the existing missing-`jiti` `PiRuntimeLaunchError` contract; when `options?.aliases` is true, resolve `JITI_ALIAS` via `(options?.hostAliases ?? resolveHostModuleAliases)(runtime.piPackageRoot)`. Return `{ command: runtime.nodeExecPath, args: [jitiCliPath, scriptPath, ...args], env }`.

2. **Detached background runs, dispatch guards, and external child hosts (`async-execution.ts`, `subagent-executor.ts`, `child-host-controller.ts`, `child-host-runtime.ts`):**
   - `isAsyncAvailable(runtime)` in `src/runs/background/async-execution.ts` performs a live regular-file and executable-access check (`getPiSpawnCommand([], runtime)` returning `true`, or `false` on error) for `"bun-binary"`, and keeps `ensureJitiCliPath(runtime.piPackageRoot) !== undefined` for `"node"`.
   - Add one shared runtime-aware diagnostic helper `formatAsyncUnavailableError(runtime)` in `src/runs/background/async-execution.ts`: retains the existing `"Cannot resolve jiti from selected Pi installation ${runtime.piPackageRoot}..."` message for `"node"`, and returns an explicit launch-error message naming `formatPiRuntimeTarget(runtime)` (the pinned `runtime.execPath`) for `"bun-binary"`.
   - `src/runs/foreground/subagent-executor.ts` replaces all four direct `data.runtime.piPackageRoot` template accesses inside `!isAsyncAvailable(data.runtime)` guards (`lines 1037, 1242, 1702, 1988`) with `formatAsyncUnavailableError(data.runtime)`.
   - `async-execution.ts` (`spawnRunner`) launches `subagent-runner.ts` via `getHelperScriptCommand` (running preflight before publishing runner config or spawning, and forwarding existing injectable `ensureJiti` and `hostAliases`), merging returned `env` (`BUN_BE_BUN: "1"` on `"bun-binary"`, `JITI_ALIAS` on `"node"`) into the detached child environment.
   - `child-host-controller.ts` launches `child-host-runtime.ts` via `getHelperScriptCommand` (running preflight before launch, forwarding injectable `ensureJiti`, keeping `ChildHostControllerDependencies.childHostCommand` override compatible with optional `env?: Readonly<Record<string, string>>`), merges returned `env` into the backend launch `environment`, and formats spawn errors with `formatPiRuntimeTarget(options.runtime)`.
   - `child-host-runtime.ts` deletes `BUN_BE_BUN` inside `attemptEnvironment` so child Pi attempts spawned by a `BUN_BE_BUN=1` host always boot as Pi.

3. **Detached runner independence (`subagent-runner.ts`, `structured-output.ts`, `execution.ts`, `async-resume.ts`):**
   - `src/runs/background/subagent-runner.ts` deletes `process.env.BUN_BE_BUN` at detached runner entry so both child Pi spawns (`runPiStreaming`) and `--export` subprocesses inherit a clean environment without per-spawn stripping.
   - `exportSessionHtml(sessionFile, outputDir, runtime, deps?)` (exported as a named test seam from `src/runs/background/subagent-runner.ts`) replaces its `dist/core/export-html/index.js` disk import with a direct argv-array `execFile` launch (no shell, bounded timeout e.g. 30s) of `getPiSpawnCommand(["--export", sessionFile, outputPath], runtime)` for both `"node"` and `"bun-binary"`. Returns `outputPath` when exit code is 0 and `outputPath` exists; on non-zero exit, timeout/signal, or missing output file, throws an `Error` including available trimmed `stderr` (and exit code or signal) so the caller records it in `shareError` without masking the completed run.
   - `migrateSessionEntriesV1ToV3(entries)` and `CURRENT_SESSION_VERSION = 3` (exported as named test seams from `src/runs/background/subagent-runner.ts`) replace the dynamic `import("@earendil-works/pi-coding-agent")` in `matchesStreamingPrefix` with an inline pure migration matching Pi's session migration: bumps the session header `version` (`1 -> 2 -> 3`), assigns deterministic unique IDs and `parentId` links for v1 entries, converts compaction `firstKeptEntryIndex` to `firstKeptEntryId` and removes `firstKeptEntryIndex`, and renames v2 `hookMessage` custom roles to `custom` for v3. Keep `matchesStreamingPrefix`'s existing ID-remapping comparison intact so deterministic locally migrated IDs compare cleanly against Pi-generated random IDs.
   - `runPiStreaming` in `src/runs/background/subagent-runner.ts` and `runSingleAttempt` in `src/runs/foreground/execution.ts` format launch errors with `formatPiRuntimeTarget`.
   - `async-resume.ts` uses `piRuntimeEquals` to compare status and result runtime identities.
   - `src/runs/shared/structured-output.ts` replaces `import { Compile } from "typebox/compile"` with `ajv` v8 (`Ajv` from `"ajv"`, `Ajv2020` from `"ajv/dist/2020.js"`, `Ajv2019` from `"ajv/dist/2019.js"`, and Draft-04 handling via `"ajv-draft-04"`) plus `ajv-formats` configured with `{ allErrors: true, strict: false, logger: false }` (preserving existing `format` validation such as `date-time`/`email` with zero console warning spam). Dialect routing preserves `typebox/compile` parity across both `structured_output` and dynamic fanout:
     - Explicit `$schema` takes precedence (routing Draft 2020-12 -> `Ajv2020`, Draft 2019-09 -> `Ajv2019`, Draft-07 -> `Ajv`, Draft-04 -> `AjvDraft04`).
     - When `$schema` is omitted, `$defs` alone does not select 2020-12 (preserving Draft-07 `$defs` and tuple `items: [...]`); recursively scan the schema for undeclared modern constraints (`prefixItems`, `unevaluatedProperties`, `unevaluatedItems`, `dependentRequired`, `dependentSchemas`) and route to `Ajv2020` when present so nested modern keywords are enforced without breaking Draft-07 tuples.
     - Preserve the exact `{ status: "valid" } | { status: "invalid"; message: string }` return contract, up to 8 formatted `instancePath: message` lines, and `invalid outputSchema: <reason>` error on schema compilation failure. Keep `typebox` strictly in optional `peerDependencies` (never `dependencies`).

4. **Doctor, package metadata, lockfile, and README (`doctor.ts`, `package.json`, `package-lock.json`, `README.md`):**
   - `src/extension/doctor.ts` emits `- runtime: ${formatPiRuntimeTarget(input.runtime)}` when `input.runtime` is present, alongside `- async support: available|unavailable` and existing failure lines when capture fails.
   - `package.json` adds `"ajv": "^8.17.1"`, `"ajv-formats": "^3.0.1"`, and `"ajv-draft-04": "^1.0.0"` to `dependencies` and `"bun": ">=1.4.3"` (matching verified Pi-Bolt Bun 1.4.3 compatibility) alongside `"node": ">=20"` in `engines`. `package-lock.json` is synchronized with the validator dependency closure and root `engines` metadata while preserving the pinned `@earendil-works/pi-*` `1.5.0` test floor.
   - `README.md` replaces the unsupported single-file binary statement with the supported runtime contract covering both Node-hosted Pi (`>=20`, CLI and SDK) and compiled standalone Bun Pi executables (verified on Pi-Bolt; requires `BUN_BE_BUN=1` interpreter mode for background and external-host helpers; notes that upstream compiled Pi binaries require `settings.npmCommand` configured to a Node-free package manager such as `bun` for Node-free installs; documents that a manifest-less Bun-compiled binary cannot be authenticated as Pi by virtual-root detection alone; no `PATH` fallback and no Node required for compiled hosts).

5. **Exhaustive moving parts:**
   - **Remove:**
     - `dist/core/export-html/index.js` dynamic import in `src/runs/background/subagent-runner.ts`
     - Dynamic `import("@earendil-works/pi-coding-agent")` in `matchesStreamingPrefix` in `src/runs/background/subagent-runner.ts`
     - `import { Compile } from "typebox/compile"` in `src/runs/shared/structured-output.ts`
     - Duplicated `nodeExecPath + jitiCliPath` command construction in `src/runs/background/async-execution.ts` and `src/execution-backend/child-host-controller.ts`
     - Un-narrowed `data.runtime.piPackageRoot` interpolation in `src/runs/foreground/subagent-executor.ts`
     - Statement declaring single-file Pi binaries unsupported in `README.md`
   - **Add:**
     - `NodePiRuntimeIdentity`, `BunBinaryPiRuntimeIdentity`, discriminated `PiRuntimeIdentity`, rooted compiled-Bun detection and Node runtime eligibility check in `capturePiRuntime`, legacy-compatible canonical `parsePiRuntime`, `piRuntimeEquals`, and `formatPiRuntimeTarget` in `src/runs/shared/pi-spawn.ts`
     - `getHelperScriptCommand` (with `getPiSpawnCommand` preflight, cached bounded `BUN_BE_BUN` interpreter-mode check, and injectable `ensureJiti`/`hostAliases`) in `src/runs/shared/jiti-cli.ts`
     - `getHelperScriptCommand` launch wiring, live `"bun-binary"` `isAsyncAvailable` check, and `formatAsyncUnavailableError` in `src/runs/background/async-execution.ts`
     - Runtime-aware `formatAsyncUnavailableError` usage across the four async guards in `src/runs/foreground/subagent-executor.ts`
     - `getHelperScriptCommand` launch wiring, `host.env` merge, and `formatPiRuntimeTarget` error formatting in `src/execution-backend/child-host-controller.ts`
     - `BUN_BE_BUN` deletion in `attemptEnvironment` in `src/execution-backend/child-host-runtime.ts`
     - Entry-level `delete process.env.BUN_BE_BUN`, exported bounded `--export` `exportSessionHtml`, exported `migrateSessionEntriesV1ToV3` + `CURRENT_SESSION_VERSION` with `matchesStreamingPrefix` ID remapping intact, and `formatPiRuntimeTarget` in `runPiStreaming` in `src/runs/background/subagent-runner.ts`
     - `formatPiRuntimeTarget` in `runSingleAttempt` in `src/runs/foreground/execution.ts`
     - `piRuntimeEquals` comparison in `src/runs/background/async-resume.ts`
     - `ajv` v8 (`ajv`, `ajv/dist/2020.js`, `ajv/dist/2019.js`, `ajv-draft-04`, `ajv-formats`) parity schema validation in `src/runs/shared/structured-output.ts`
     - Positive `- runtime:` output line in `src/extension/doctor.ts`
     - Validator dependencies and `"bun": ">=1.4.3"` engine entry synchronized across `package.json` and `package-lock.json`
     - Compiled Bun Pi runtime contract in `README.md`
     - Canonical tagged Node fixture updates in `test/support/mock-pi.ts`, `test/unit/pi-spawn.test.ts`, `test/unit/nested-events.test.ts`, plus unit and integration tests in `test/unit/pi-spawn-install-root.test.ts`, `test/unit/pi-spawn-compiled.test.ts`, `test/unit/structured-output.test.ts`, `test/unit/package-manifest.test.ts`, `test/unit/subagent-runner-compiled.test.ts`, `test/unit/async-resume.test.ts`, `test/unit/doctor.test.ts`, `test/unit/execution-child-host-controller.test.ts`, and `test/integration/compiled-pi-host.test.ts`

6. **Authorized paid / external regression actions (opt-in real dual-host verification):**
   - Separate from default `npm run test:all` / CI (which stays strictly offline and deterministic). Gated behind an explicit opt-in environment flag with prerequisite checks for local `pi` (Node) and local `pi-bolt` (compiled Bun, run with `PATH=/usr/bin:/bin` and no `node` on `PATH`) plus configured provider credentials and bounded per-case timeouts.
   - Exercises `pi-gauntlet` usage patterns (`async: false` single/parallel tasks with `output:`/`cwd:`, sequential chain with `outputSchema`, `async: true` + `status`/`resume`, `share: true`, `doctor`, isolated packed tarball install, and `reloadExecutionBackend`) on both real hosts. Delivery requires recorded evidence from both real hosts.
   - Safety guards for live runs: isolate `gh` in both host profiles with a non-publishing stub or unavailable command on `PATH` so `share: true` verifies the generated HTML artifact locally and never publishes a real GitHub gist; copy the compiled executable to a disposable temp path for the rename/removal fail-closed check rather than mutating the installed `pi-bolt` binary.
   - Approving this spec authorizes these bounded paid live runs across the whole flow (seed, rows, repairs, and finish) without per-step permission prompts.

## Errors and edge cases

- **Fail-closed capture and host identity boundary:** Non-Bun, non-Node hosts (such as Node SEA or arbitrary binaries) fail closed even when supplied with a valid `@earendil-works/pi-coding-agent` `installRoot`. The compiled Bun branch matches only rooted virtual entrypoints with a non-empty path (`/$bunfs/`, `~BUN`, `%7EBUN`), enforces `isFile()` + `X_OK`, rejects foreign sibling `<installRoot>/package.json` manifests, and never falls through into Node CLI/SDK resolution. When no sibling `package.json` exists, the virtual root alone cannot authenticate a manifest-less foreign Bun-compiled binary (such as a manifest-less Bun-compiled SDK wrapper) as Pi; this limitation is documented in `README.md`.
- **Renamed or removed compiled executable or Node/Pi entry:** `getPiSpawnCommand` and `getHelperScriptCommand` preflight both variants (`checkAvailability` + Node owner checks) before publishing runner config or spawning either helper, failing closed with `PiRuntimeLaunchError` and spawning nothing from `PATH`. `isAsyncAvailable` performs a live regular-file and `X_OK` check on compiled hosts, and `subagent-executor.ts`'s four async guards emit `formatAsyncUnavailableError(runtime)` naming `runtime.execPath` instead of a Node `jiti` error.
- **Unsupported `BUN_BE_BUN` interpreter mode:** If a compiled executable ignores `BUN_BE_BUN=1` (returning non-zero, timing out, printing an unknown-option error on `--eval`, or returning bare CLI `--version` output without positive `pi-cohort-bun:<bun-semver>` execution on the bounded cached preflight check), `getHelperScriptCommand` fails closed with `PiRuntimeLaunchError` before launching a helper so Pi never boots with helper script paths as its prompt.
- **`BUN_BE_BUN` isolation:** `BUN_BE_BUN=1` is attached only to helper script launches (`subagent-runner.ts`, `child-host-runtime.ts`). `subagent-runner.ts` deletes `process.env.BUN_BE_BUN` at entry (covering child Pi spawns and `--export`), and `child-host-runtime.ts` deletes `BUN_BE_BUN` inside `attemptEnvironment`.
- **Legacy persisted state and cross-kind resume conflict:** In-memory and newly persisted Node records carry canonical `kind: "node"`. `parsePiRuntime` normalizes legacy omitted-`kind` 3-field records to `kind: "node"`, requires a non-empty absolute `execPath` on `"bun-binary"`, and rejects mixed Node/Bun identity fields. Resuming with mismatched kinds (`"node"` vs `"bun-binary"`) or differing `execPath` values fails with the existing runtime conflict error.
- **HTML export failure and timeout:** `exportSessionHtml` runs the pinned exporter directly via argv array (`execFile`, no shell) with a bounded timeout; non-zero exit, signal/timeout, or missing output file throws an error including available trimmed `stderr`, recorded as `shareError` without masking the completed run.
- **`ajv` validation parity:** Invalid schemas return `{ status: "invalid", message: "invalid outputSchema: ..." }`; `logger: false` suppresses console warning spam while `ajv-formats` preserves `format` validation (`date-time`, `email`, etc.); explicit `$schema` takes precedence (Draft-07, Draft 2020-12 via `ajv/dist/2020.js`, Draft 2019-09 via `ajv/dist/2019.js`, Draft-04 via `ajv-draft-04`); undeclared schemas route to `Ajv2020` only on recursive detection of modern keywords (`prefixItems`, `unevaluatedProperties`, `unevaluatedItems`, `dependentRequired`, `dependentSchemas`), never on `$defs` alone, preserving Draft-07 tuple `items: [...]`.
- **No-Node clean-profile install and reload:** Installing a packed `pi-cohort` tarball into an isolated profile under Pi-Bolt with `PATH=/usr/bin:/bin` resolves validator dependencies and `jiti` on disk, keeps `typebox` peer-only with zero Pi host-provided startup warnings, registers `subagent`, and passes `reloadExecutionBackend`. Upstream compiled Pi binaries require `settings.npmCommand` configured to a Node-free package manager for Node-free installs.

## Tests

- Compiled Bun capture matches rooted virtual entrypoints (`/$bunfs/root/pi`, `~BUN`, `%7EBUN` root forms) and rejects arbitrary substrings/empty entrypoints; succeeds with staged Pi manifest (missing JS bin) and without manifest; throws directly without falling through to Node on foreign sibling manifests; rejects non-Node, non-Bun hosts even with a valid `@earendil-works/pi-coding-agent` `installRoot`; enforces regular-file + `X_OK` at capture and launch; preserves Node CLI/SDK pinning - `test/unit/pi-spawn-install-root.test.ts`
- Canonical tagged `{ kind: "node", ... }` expectations updated across `test/support/mock-pi.ts`, `test/unit/pi-spawn.test.ts`, and `test/unit/nested-events.test.ts` alongside separate untagged serialized fixtures proving legacy read compatibility; `parsePiRuntime` validates `"bun-binary"`, rejects relative `execPath` and mixed identity fields; `piRuntimeEquals` and `formatPiRuntimeTarget` behave as specified; `getHelperScriptCommand` (in `jiti-cli.ts`) runs `getPiSpawnCommand` preflight for both variants (asserting zero spawn when pinned Node, Node Pi entry, or compiled executable is removed), forwards injectable `ensureJiti`/`hostAliases`, preserves missing-`jiti` `PiRuntimeLaunchError`, and fails closed when the bounded `BUN_BE_BUN` interpreter check fails; actual async dispatch through `subagent-executor.ts` after compiled executable removal reports a launch error naming the pinned `execPath` and starts nothing - `test/unit/pi-spawn.test.ts`, `test/unit/pi-spawn-compiled.test.ts`, `test/unit/nested-events.test.ts`
- `validateStructuredOutputValue` parity suite tests identical valid and invalid inputs against previous `typebox/compile` behavior (covering structured output and dynamic fanout, `format` validation with zero console warnings, explicit `$schema` drafts 2020-12 / 2019-09 / draft-07 / draft-04, Draft-07 `$defs` + tuple `items: [...]`, nested undeclared `prefixItems`/`unevaluatedProperties`/`dependentRequired`, 8-line error cap, and `invalid outputSchema:`); `package.json` and `package-lock.json` stay synchronized with `typebox` peer-only, validator deps in `dependencies`, `engines.node >=20`, `engines.bun >=1.4.3`, and pinned `@earendil-works/pi-*` `1.5.0` test floor - `test/unit/structured-output.test.ts`, `test/unit/package-manifest.test.ts`
- Named runner test seams (`migrateSessionEntriesV1ToV3`, `CURRENT_SESSION_VERSION`, `exportSessionHtml`): migration parity compared directly against devDependency `@earendil-works/pi-coding-agent`'s `migrateSessionEntries` and `CURRENT_SESSION_VERSION` (header version bump, parent linking, `firstKeptEntryIndex -> firstKeptEntryId` conversion and deletion, `hookMessage -> custom`, plus `matchesStreamingPrefix` ID remapping); runner import boundary guard extended to forbid dynamic `@earendil-works/pi-coding-agent` and any `typebox` imports; `exportSessionHtml` runs pinned `<pi> --export <session> <out>` via direct argv array with bounded timeout, inherits clean env after entry-level `delete process.env.BUN_BE_BUN`, and surfaces non-zero exit/timeout/stderr or missing output in `shareError` without masking run results - `test/unit/subagent-runner-compiled.test.ts`, `test/unit/pi-spawn-install-root.test.ts`
- `async-resume` accepts matching `"bun-binary"` identities and rejects differing `execPath` or `"node"` vs `"bun-binary"` conflicts - `test/unit/async-resume.test.ts`
- `doctor` displays `- runtime: compiled Pi executable <execPath>` and `- async support: available` with no capture failure on `"bun-binary"`, displays Node runtime identity on `"node"`, and preserves `- runtime capture: failed - ...` on capture errors - `test/unit/doctor.test.ts`
- `execution-child-host-controller` launches `child-host-runtime.ts` with `BUN_BE_BUN: "1"` on `"bun-binary"` without resolving Pi `jiti`, runs `getPiSpawnCommand` preflight, formats spawn errors with `formatPiRuntimeTarget`, and `child-host-runtime` strips `BUN_BE_BUN` from spawned child Pi attempts - `test/unit/execution-child-host-controller.test.ts`
- Default offline cross-OS integration tests (run in `npm run test:integration` / `npm run test:all` across Linux, macOS, and Windows) using a simulated compiled Bun executable and mock provider / `test/support/mock-pi.ts` decoy (platform-gating Unix-only external child-host cases on `win32`) covering foreground single/parallel/chain, `async: true` + resume, `share: true` (`--export`), legacy v1 fork prefix, and renamed-executable fail-closed against a `PATH` decoy `pi`; separate explicitly opt-in dual-host live verification (gated on env flag + local `pi`/`pi-bolt` binaries + credentials, skipped in CI, bounded timeouts, `gh` isolated so no gist is published, disposable executable copy for rename check) covering real `pi` and `pi-bolt` (`PATH=/usr/bin:/bin`) across `pi-gauntlet` usage patterns, packed tarball install with zero host-provided warnings, `doctor`, and `reloadExecutionBackend`, with evidence from both real hosts required for delivery - `test/integration/compiled-pi-host.test.ts`

## Documentation impact

Materiality bar per `documentation-impact.md`:

- Feature / user-facing docs introduced: none
- Materially amended existing docs: `README.md` (replaces unsupported single-file binary statement with compiled Bun Pi runtime contract - clears Communication contracts / integrations and Architecture); `CHANGELOG.md - deferred: release`
- Derived / memory docs invalidated: none

## Out of scope

- Non-Bun compiled standalone binaries (such as Node SEA) that lack a built-in script-interpreter mode like `BUN_BE_BUN=1`
- Compiling user extensions with `pi-bolt compile` or depending on Pi-Bolt's built-in subagent feature
- Adding new configuration settings for runtime selection or modifying `doc/configuration.md`
- Removing `jiti` or Node `JITI_ALIAS` support for Node-hosted Pi (`>=20`)
- Moving `typebox` into `package.json#dependencies`
