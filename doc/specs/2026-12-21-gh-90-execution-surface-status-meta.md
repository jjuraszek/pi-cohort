# Record executionSurface in background status.json and artifact *_meta.json

**Ticket:** #90
**Goal:** Persist full `executionSurface` metadata on background `status.json` step entries (live leased `handle`, then `handle` and `retained` after finish) and in foreground and background artifact `*_meta.json` files for external-backend runs, while omitting it on native runs with zero regression for non-`cmux` setups.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** none

## Problem

External execution runs currently attach `executionSurface` (`{ handle, retained }`) only to the in-memory foreground `SingleResult` (`src/runs/foreground/execution.ts:1054-1071`) and to the background completion notification written to `RESULTS_DIR/<id>.json` (`src/runs/background/subagent-runner.ts:1436, 2393, 2719, 2841, 3015-3046`). Durable per-run `status.json` step entries under `<PI_CODING_AGENT_DIR>/pi-cohort/async-subagent-runs/<id>/` record only `backend` (`"undecided" | "native" | "external"`), and artifact `*_meta.json` files omit `executionSurface` in both foreground and background modes. As a result, operators and external-backend tooling cannot inspect which external surface a running or finished background child used from `status.json`, nor correlate artifact bundles back to their external surface via `*_meta.json`.

### Checked claims and ground truth

- **Held - foreground and background results already carry `executionSurface`:** Verified in `src/runs/foreground/execution.ts:1054-1071`, `src/runs/background/subagent-runner.ts:1423-1436, 2393, 2719, 2841`, and `src/shared/types.ts:428-431, 464`. `externalOwner` (`src/runs/shared/external-execution.ts:104-113, 296-303, 544-599`) exposes `externalOwner.surface` immediately on lease acquisition and returns `{ handle, retained }` from `externalOwner.finish(...)`, with both callers falling back to `{ handle: externalOwner.surface, retained: true }` on finish error.
- **Held - `status.json` and `*_meta.json` omit `executionSurface` at every write site:** Verified in `src/shared/types.ts:666-705` (`AsyncStatus.steps[]`), `src/runs/background/subagent-runner.ts:1386-1402, 1804-1809, 2350-2375, 2650-2675, 2840-2865`, `src/runs/foreground/execution.ts:999-1015`, `src/shared/artifacts.ts:35-37`, `src/runs/background/async-execution.ts:288-296, 348-359`, and `src/runs/background/stale-run-reconciler.ts:80-130, 195-215`.
- **Held - pre-finish metadata write failures veto `"delivered"` closure in both modes:** Verified in `src/runs/foreground/execution.ts:986-1057` (`postLoopError` forces `delivered = false`), `src/runs/background/subagent-runner.ts:1372-1436` (catch sets `effectiveFinalExitCode = 1`, forcing `isDelivered = false`), and `test/integration/background-external-execution.test.ts:807-866` (explicitly asserts a `metadata` directory obstruction keeps `closes === 0` and `retained === true`). Moving the only `*_meta.json` write after `externalOwner.finish(...)` would break that retention invariant.
- **Corrected - background `result.json` is a disposable notification file, not durable history:** Checked `doc/observability.md:99-113`, `src/runs/background/async-execution.ts:658-663, 884-889`, and `test/integration/detached-external-orchestration.test.ts:140`. The ticket's `result.json` name is the detached test fixture filename; production top-level runs write `RESULTS_DIR/<id>.json` and delete it once consumed. Durable per-run state lives in `status.json`.
- **Held - `../pi-gauntlet` compatibility:** Searched `../pi-gauntlet` for `status.json`, `_meta.json`, `executionSurface`, `AsyncStatus`, `async-subagent`, `pi-cohort`, and `subagent(`. `pi-gauntlet` dispatches native subagents via `subagent()` and reads `SingleResult` (`{ agent, exitCode }` in `extensions/phase-tracker.ts:128`); it does not read `status.json`, `*_meta.json`, or `executionSurface`. Leaving native metadata writes untouched and native `status.json` writes byte-identical guarantees zero regression for `../pi-gauntlet` and typical setups without `cmux`.
- **Held - local runtime and test dependencies:** Verified `pi` 1.10.0, `pi-cohort` 8.7.0 (`package.json:1-10`), `node` v26.15.1, `jiti`, ESM test loaders (`test/support/register-loader.mjs`, `test/support/ts-loader.mjs`, `test/support/isolate-test-env.mjs`), and synthetic external-backend fixtures (`test/fixtures/detached-execution-backend/`).
- **Not checked - live terminal multiplexer adapter (`cmux` / `pi-cohort-mux`):** Checked via `which cmux` and the local npm install; neither `cmux` nor `pi-cohort-mux` is installed here, and #90 supplies no adapter version or run capture. Verification uses the repository's synthetic external-backend fixtures.

### Related specifications (builds on)

- `doc/specs/2026-12-02-gh-83-child-check-command.md`: preserve routing classification on each `status.json` step and extend its callback wiring without changing `/child-check` eligibility.
- `doc/specs/2026-09-06-mux-execution-backends.md`: persist surface metadata at the foreground and background owner boundaries, not in public dispatch or mux-specific adapters.
- `doc/specs/2026-10-29-gh-36-interrupt-child-teardown.md`: mirror the stored one-shot cleanup outcome (`retained`) without repeating cleanup or changing pause semantics.
- `doc/specs/2026-10-19-gh-24-file-only-failure-pointer.md`: preserve existing mode-specific failure reporting and output preservation when artifact persistence fails.
- `doc/specs/2026-11-11-gh-61-foreground-max-runtime-cap.md`: a capped startup that already acquired an external owner still runs retained finish, unlike cancellation before lease acquisition.

### Framing

Framing: kept - checked all `status.json` and `*_meta.json` write sites, `external-execution.ts` lifecycle, `stale-run-reconciler.ts`, and the pre-finish metadata retention invariant (which fits within the ticket's two-phase Idea option rather than contradicting the ask).

## Acceptance criteria

Ticket #90, Acceptance Criteria, rows verbatim:

- [ ] While a background run is executing on an external backend, its `status.json` step entry includes the leased `executionSurface.handle` (`backend`, `surface.kind`, `surface.id`).
  in-scope
- [ ] Once that background run finishes, its `status.json` step entry includes `executionSurface` with both `handle` and `retained`.
  in-scope
- [ ] Foreground and background runs with artifact metadata enabled write `executionSurface` to `*_meta.json` when an external backend was used, and omit it for native runs.
  in-scope

## Legs

### Leg: jjuraszek/pi-cohort
branch: feat/execution-surface-status-meta
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: env -u PI_CODING_AGENT_DIR npm run test:all
Rules: AGENTS.md
Rules: AGENTS.core.md
Rules: README.md
Rules: CHANGELOG.md
Rules: doc/agents-and-chains.md
Rules: doc/observability.md
Rules: doc/handoff-template.md
Rules: .pi/gauntlet.md
Rules: .agents/skills/release/SKILL.md
scope: AC 1, AC 2, AC 3
design: Persist full `ExecutionSurfaceHandle` and settled `retained` state in `src/shared/types.ts`, `src/runs/background/subagent-runner.ts`, `src/runs/foreground/execution.ts`, `src/runs/background/stale-run-reconciler.ts`, `doc/observability.md`, and unit/integration tests under `test/unit/` and `test/integration/`, leaving native metadata writes untouched and native `status.json` writes byte-identical.

## Design

### 1. Handle shape and shared step schema (`src/shared/types.ts`)

Both `status.json` and `*_meta.json` store the full `ExecutionSurfaceHandle` returned by the execution backend (`protocolVersion`, `backend`, `surface: { kind, id }`, `display: { label, hint }`, `data`), matching `SingleResult.executionSurface` and `RESULTS_DIR/<id>.json`. Tooling can inspect display metadata or pass the stored handle straight to `backend.reattach(handle)` or `backend.close(handle)` without reconstructing a partial handle.

Keep `ExecutionSurfaceResult` (`{ handle: ExecutionSurfaceHandle; retained: boolean }`) strict for settled results. Add `ExecutionSurfaceState`:

```ts
export interface ExecutionSurfaceState {
	handle: ExecutionSurfaceHandle;
	retained?: boolean;
}
```

Add `executionSurface?: ExecutionSurfaceState` to `AsyncStatus["steps"][number]` right beside `backend?: ChildBackend`. `AsyncJobStep` and `RunnerStatusStep` inherit the field automatically. Native steps leave `executionSurface` `undefined` so `JSON.stringify` omits the key completely.

### 2. Live and finished background `status.json` (`src/runs/background/subagent-runner.ts`, `src/runs/background/stale-run-reconciler.ts`)

- **Reuse `SingleStepContext.onBackend`, its three adapters, and `publishBackend`:** Keep `task: string` required on `SingleStepContext.onBackend` and `publishBackend` (`src/runs/background/subagent-runner.ts:776-780, 1804-1809`), and add an optional third parameter `executionSurface?: ExecutionSurfaceState`:
  - Forward all three arguments `(backend, task, executionSurface)` through all three `onBackend` callback adapters (`src/runs/background/subagent-runner.ts:2319, 2621, 2795`), which are the only status-publishing `onBackend` writers.
  - Update `publishBackend`'s no-op guard to skip the write only when `step.backend === backend && step.task === task && (executionSurface === undefined || step.executionSurface === executionSurface)`. This ensures publishing `{ handle }` flushes `status.json` even though `step.backend` was already set to `"external"` during backend selection, while keeping native status writes byte-identical.
  - Assign `step.executionSurface = executionSurface` only when `executionSurface !== undefined`, then flush via `writeStatusPayload()`. When `executionSurface` is omitted on a later call, preserve any existing `step.executionSurface` on the step rather than overwriting it.
- **Publish leased handle inside the candidate-loop `try`:** In `runSingleStepAttempts` (`src/runs/background/subagent-runner.ts:966`), place `ctx.onBackend?.("external", taskForCompletionGuard, { handle: externalOwner.surface })` as the **first statement inside the candidate-loop `try {`**, after `ctx.registerInterrupt?.(...)` and before the `for (let index ...)` loop launches any attempt. Pass `taskForCompletionGuard` (the resolved task before acceptance prompt text is appended), never `undefined`. Do not place this publish inside the `createExternalExecution` startup `try` (`945-961`), whose `catch` returns before finalization. If the live publish throws inside the candidate-loop `try`, the `catch` converts it into an attempt failure (`safeExternalFailure("attempt", error)` with `exitCode: 1`), skips launching any attempt, and proceeds linearly to one `externalOwner.finish("retained")` call.
- **Publish settled `{ handle, retained }` at all three completion sites:** In `src/runs/background/subagent-runner.ts`, at all three `runSingleStep` completion sites (dynamic parallel ~2360, static parallel ~2695, sequential ~2815), assign `statusPayload.steps[...].executionSurface = singleResult.executionSurface` (leaving it `undefined` when `singleResult.executionSurface` is `undefined`, i.e., native runs and pre-lease startup failures) before the existing completion `writeStatusPayload()`. Use the exact `{ handle, retained }` returned by `externalOwner.finish(...)` (or its error fallback `{ handle: externalOwner.surface, retained: true }`); never infer `retained` from `exitCode` or disposition.
- **Stale-run reconciliation (`src/runs/background/stale-run-reconciler.ts`):**
  - Add `id?: string` and `executionSurface?: ExecutionSurfaceResult` to `ResultChildOutcome`.
  - In `terminalStatusFromResult`, match surface data by child ID (`step.id` against `child.id`) when IDs are present; allow positional fallback (`repair.results?.[index]`) only when legacy records without IDs establish an unambiguous match. When a match is missing or ambiguous (for example, after an empty dynamic group placeholder shifts positional indices), preserve the existing `step.executionSurface` instead of attaching a sibling's handle.
  - Keep `buildFailedRepair` spreading existing step fields unchanged so a step whose runner crashed after acquiring a lease reaches terminal `failed` status retaining `{ handle }` with `retained` omitted (meaning the runner exited before `finish(...)` settled and the surface disposition is unknown).

### 3. Artifact `*_meta.json` in foreground and background (`src/runs/foreground/execution.ts`, `src/runs/background/subagent-runner.ts`)

Native runs (`!externalOwner`) are completely untouched in both modes: they execute the exact existing single metadata write (`writeMetadata` in foreground, `fs.writeFileSync` in background), omit `executionSurface`, and perform zero additional I/O.

For external runs (`externalOwner` defined), attach the external payload inside each mode's existing metadata write branch (foreground: `artifactPathsResult && options.artifactConfig?.enabled !== false && options.artifactConfig?.includeMetadata !== false` at `execution.ts:986, 998`; background: `artifactPaths && ctx.artifactConfig?.enabled !== false && ctx.artifactConfig?.includeMetadata !== false` at `subagent-runner.ts:1370, 1388`):

1. **Pre-finish metadata write (preserves delivery veto):** Include `executionSurface: { handle: externalOwner.surface }` in the existing pre-finish metadata payload alongside all existing per-mode fields. Capture `{ metadataPath, payload }` only after that external write succeeds. If the pre-finish write throws, existing error handling runs unchanged (`postLoopError` in foreground, `effectiveFinalExitCode = 1` in background), vetoing `"delivered"` (passing `"retained"` to `externalOwner.finish(...)`) and skipping step 2 because nothing was captured. `externalOwner.finish("retained")` determines the actual `retained` outcome (keeping the surface open with zero `backend.close` calls on an ordinary post-attempt metadata obstruction, while preserving an earlier explicit cleanup or unused-host teardown outcome when one applies).
2. **Post-finish atomic metadata rewrite:** Gate the rewrite strictly on the captured pre-finish external write record. Run it immediately after finish settles and before `outputMode === "file-only"` failure-pointer handling (foreground: right after the `if (postLoopError)` block at `execution.ts:1066-1074`; background: directly after assigning `executionSurface` from `externalOwner.finish(...)` at `subagent-runner.ts:1436`, before the `file-only` pointer block and the later background `outputFile` rewrite at `1452-1459`). Rewrite `metadataPath` atomically using `writeAtomicJson` (`src/shared/atomic-json.ts`) with the captured payload updated to carry:
   - settled `executionSurface` (`{ handle, retained }`, whether from a normal `finish(...)` return or from the finish-error fallback `{ handle: externalOwner.surface, retained: true }`),
   - the current `exitCode` (`result.exitCode` in foreground; `effectiveFinalExitCode` in background), and
   - in foreground, the current `error` (`result.error`).
   Because foreground evaluates acceptance between the first metadata write and `finish(...)`, this snapshot intentionally reflects foreground acceptance failures as well as `finish()`/`postLoopError` updates, while not reflecting failures from later background post-finish output writes.
3. **Post-finish rewrite failure semantics:** If the post-finish `writeAtomicJson` call throws:
   - Do **not** re-call `externalOwner.finish(...)` and do **not** mutate the settled `executionSurface.retained` value.
   - Leave the intact pre-finish `{ handle }` metadata file on disk (`writeAtomicJson` removes its temp file in `finally`).
   - Surface the failure on the run result before `file-only` failure-pointer handling: set `exitCode = 1` and append/set `safeExternalFailure("cleanup")` in foreground (`"External execution cleanup failed"`), or append/set `safeExternalFailure("output persistence", error)` in background, so the persistence error is never silently swallowed.

### 4. Moving parts

- **Remove:** none.
- **Add:**
  - `src/shared/types.ts`: `ExecutionSurfaceState` interface and optional `executionSurface?: ExecutionSurfaceState` on `AsyncStatus["steps"][number]`.
  - `src/runs/background/subagent-runner.ts`: keep `task: string` required and add optional `executionSurface?: ExecutionSurfaceState` with the updated dedupe guard on `SingleStepContext.onBackend` and `publishBackend`; forward `(backend, task, executionSurface)` through all three `onBackend` callback adapters (`2319, 2621, 2795`); publish `{ handle: externalOwner.surface }` with `taskForCompletionGuard` as the first statement of the candidate-loop `try` (`966`) after `ctx.registerInterrupt?.(...)`; assign `executionSurface` at all three `runSingleStep` completion sites (dynamic parallel, static parallel, sequential); inside the existing metadata write branch, write pre-finish `executionSurface: { handle }` and capture `{ metadataPath, payload }`, then run the post-finish `writeAtomicJson` settled update before `file-only` failure-pointer handling with `safeExternalFailure("output persistence", error)` on rewrite failure.
  - `src/runs/foreground/execution.ts`: inside the existing metadata write branch, write pre-finish `executionSurface: { handle }` and capture `{ metadataPath, payload }`, then run the post-finish `writeAtomicJson` settled update after the `if (postLoopError)` block and before `file-only` failure-pointer handling with `safeExternalFailure("cleanup")` on rewrite failure (importing `writeAtomicJson` from `src/shared/atomic-json.ts`).
  - `src/runs/background/stale-run-reconciler.ts`: optional `id?: string` and `executionSurface?: ExecutionSurfaceResult` on `ResultChildOutcome`, and ID-matched `executionSurface` propagation in `terminalStatusFromResult` with unambiguous legacy positional fallback only (preserving existing `step.executionSurface` otherwise).
  - `doc/observability.md`: document `executionSurface` on `status.json` step entries (live `{ handle }`, finished `{ handle, retained }`, and repaired terminal `{ handle }` with `retained` omitted when a runner died before `finish(...)` settled so the surface disposition is unknown) and `*_meta.json` (external runs only; omitted for native runs).
  - Unit and integration tests in `test/unit/stale-run-reconciler.test.ts`, `test/unit/external-foreground-execution.test.ts`, `test/integration/background-external-execution.test.ts`, `test/integration/detached-external-orchestration.test.ts`, `test/integration/foreground-external-execution.test.ts`, and `test/integration/async-status.test.ts`.

### 5. Paid or external actions

None. All implementation and verification run locally using `env -u PI_CODING_AGENT_DIR npm run test:all` with the repository's synthetic external-backend fixtures.

## Errors and edge cases

- **Native runs (typical setup without `cmux`, including `../pi-gauntlet`):** `externalOwner` is `undefined`. `status.json` steps and `*_meta.json` omit `executionSurface` (key absent from serialized JSON); native metadata writes are untouched and native `status.json` writes remain byte-identical with zero extra I/O.
- **External startup failure before lease acquisition:** `createExternalExecution(...)` throws before yielding a lease; `externalOwner` stays `undefined`, so `status.json` and `*_meta.json` omit `executionSurface`.
- **Live status publish error after lease acquisition:** Publishing `{ handle }` is the first statement inside the candidate-loop `try` (`subagent-runner.ts:966`), after `ctx.registerInterrupt?.(...)`. A thrown status write is caught as an attempt failure (`safeExternalFailure("attempt", error)`, `exitCode: 1`), launches no attempt, and proceeds to one `externalOwner.finish("retained")` call rather than leaking the lease.
- **Model-fallback retries within an external step:** One `externalOwner` lease spans all candidate model attempts for a leaf step; `{ handle }` remains published on `status.json` across retries and is upgraded to `{ handle, retained }` once after `finish(...)` settles.
- **Pre-finish metadata write failure (external run):** Both foreground (`postLoopError`) and background (`effectiveFinalExitCode = 1`) veto `"delivered"`, pass `"retained"` to `externalOwner.finish(...)`, and skip the post-finish metadata rewrite because no pre-finish external payload was captured. On an ordinary post-attempt metadata obstruction, `externalOwner.finish("retained")` leaves the surface open with zero `backend.close` calls; if the owner already closed the surface explicitly or tore down an unused host, the persisted result still mirrors the owner's actual `retained` value.
- **Post-finish metadata rewrite failure (external run):** The settled surface disposition is never re-run or fabricated; the intact pre-finish `{ handle }` metadata file stays on disk; temp files are cleaned up by `writeAtomicJson`; the run result surfaces `exitCode: 1` with `safeExternalFailure("cleanup")` in foreground or `safeExternalFailure("output persistence", error)` in background before `file-only` failure-pointer handling.
- **`externalOwner.finish(...)` failure:** Existing fallback yields `{ handle: externalOwner.surface, retained: true }` and `exitCode: 1`; both `status.json` and the post-finish `*_meta.json` rewrite persist `{ handle, retained: true }` and `exitCode: 1`.
- **Background runner crash / stale-run reconciliation:** `buildFailedRepair` preserves an already-written live `{ handle }` on `status.json` without inventing `retained` - this (along with any repaired step lacking a matching settled result) is the one terminal state where `executionSurface` carries `{ handle }` with `retained` omitted, meaning the surface disposition is unknown. `terminalStatusFromResult` matches `{ handle, retained }` from `RESULTS_DIR/<id>.json` by child ID (using positional fallback only for unambiguous legacy records) so an empty dynamic group placeholder cannot attach an external surface to a native leaf.
- **Artifact metadata disabled (`artifactConfig?.enabled === false`, `artifactConfig?.includeMetadata === false`, or no artifacts directory configured):** No `*_meta.json` file is written; background `status.json` still publishes live and finished `executionSurface`.

## Tests

- Live background `status.json` step includes full leased `executionSurface.handle` (`protocolVersion`, `backend`, `surface.kind`, `surface.id`, `display`, `data`) while retaining the unchanged resolved `task` and matching the correct leaf while running on an external backend - `test/integration/detached-external-orchestration.test.ts`, `test/integration/background-external-execution.test.ts`
- Throwing live lease publication on background `status.json` becomes an attempt failure with no attempt launched and runs `externalOwner.finish("retained")` once - `test/integration/background-external-execution.test.ts`
- Finished background `status.json` step includes `executionSurface` with both `handle` and `retained` (`retained: false` on delivery, `retained: true` on retained failure or finish failure, and `retained: false` on a failed leaf closed by earlier explicit cleanup matching both notification and `*_meta.json`) across sequential, static parallel, and dynamic parallel runs - `test/integration/detached-external-orchestration.test.ts`, `test/integration/background-external-execution.test.ts`
- Foreground and background runs with artifact metadata enabled write settled `executionSurface` (`{ handle, retained }`) to `*_meta.json` for external runs and omit `executionSurface` for native runs - `test/integration/foreground-external-execution.test.ts`, `test/integration/background-external-execution.test.ts`
- Native background `status.json` omits `executionSurface` both live and after finish, and existing native unit/integration suites pass without regression - `test/integration/async-status.test.ts`, `test/integration/detached-external-orchestration.test.ts`, `test/integration/foreground-external-execution.test.ts`
- Pre-lease external startup failure omits `executionSurface` from `status.json` and `*_meta.json` - `test/integration/background-external-execution.test.ts`, `test/integration/foreground-external-execution.test.ts`
- Ordinary post-attempt pre-finish metadata write failure vetoes `"delivered"`, keeps the external surface open with zero `backend.close` calls, and skips post-finish metadata rewrite - `test/integration/background-external-execution.test.ts`, `test/integration/foreground-external-execution.test.ts`
- Post-finish metadata rewrite failure preserves the intact pre-finish `{ handle }` file on disk, does not re-call `externalOwner.finish(...)` or flip settled `retained`, and reports `exitCode: 1` with `safeExternalFailure("cleanup")` in foreground and `safeExternalFailure("output persistence", error)` in background - `test/unit/external-foreground-execution.test.ts`, `test/integration/background-external-execution.test.ts`
- `externalOwner.finish(...)` failure records `{ handle, retained: true }` and `exitCode: 1` in both `status.json` and `*_meta.json` - `test/integration/background-external-execution.test.ts`, `test/integration/foreground-external-execution.test.ts`
- Stale-run reconciliation preserves live `{ handle }` with `retained` omitted on `buildFailedRepair`, propagates `{ handle, retained }` by child ID on `terminalStatusFromResult`, and handles an empty dynamic group placeholder followed by native and external leaves without attaching an external handle to a native leaf - `test/unit/stale-run-reconciler.test.ts`
- Live `cmux` / `pi-cohort-mux` adapter end-to-end verification - none: live adapter is not installed in this environment; synthetic external-backend fixtures cover the protocol contract

## Documentation impact

Evaluated against `documentation-impact.md`:

- Feature / user-facing docs introduced: none
- Materially amended existing docs: `doc/observability.md` (clears Communication contracts / integrations and Operations / tunable parameters: documents `executionSurface` on durable `status.json` step entries and artifact `*_meta.json`, including live `{ handle }`, settled `{ handle, retained }`, repaired terminal `{ handle }` with `retained` omitted for unknown disposition, and native omission); `CHANGELOG.md` - deferred: release
- Derived / memory docs invalidated: none

## Out of scope

- Retry/fallback diagnostic attribution (`pi-cohort#91`), lease close/exit handling changes (`pi-cohort#92`), and cross-adapter retention accuracy (`pi-cohort-mux#34`).
- Windows or Zed external execution backend support.
- Unifying foreground `writeMetadata` and background `fs.writeFileSync` native metadata writers into a new abstraction in `src/shared/artifacts.ts`.
- Any changes to `../pi-gauntlet` or external mux adapter packages.
