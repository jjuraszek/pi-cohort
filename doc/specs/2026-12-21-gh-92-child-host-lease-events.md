# Reject startup and active attempts on child-host lease loss

**Ticket:** #92
**Goal:** Reject external child-host readiness and active attempts immediately when the multiplexer emits terminal lease events, while keeping matching `exited` as the sole host-exit proof and protecting core-initiated teardown waits.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** none

## Problem

When `pi-cohort` runs a subagent through an external execution backend (such as a terminal multiplexer), `createChildHostController` in `src/execution-backend/child-host-controller.ts` owns the sole production `lease.events` consumer loop (`src/execution-backend/child-host-controller.ts:154-160`). Today that loop inspects only `exited` events matching `lease.handle.surface` to resolve `hostExit`, ignoring all other `ExecutionBackendEvent` facts and ignoring pre-ready `exited` for readiness settlement:

1. **Pre-ready failure stalls on the ready deadline:** If the leased surface closes, its host process exits, or the multiplexer backend disconnects before `child-host-runtime` connects and sends `host_ready`, `controller.ready` stays pending until `createExternalExecution` times out at `readyTimeoutMs` (default 30,000 ms in `src/runs/shared/external-execution.ts:296-302`).
2. **Active surface loss stalls on attempt timers:** If the multiplexer unexpectedly closes the leased surface or disconnects while an attempt is active and the control socket has not yet reported EOF, `startAttempt` stays pending until `startDeadlineMs` (default 300,000 ms) or silence timers fire.
3. **Naive failure routing breaks teardown and exit evidence:** Routing lease events blindly through the controller's existing `fail(cause)` helper (`src/execution-backend/child-host-controller.ts:83-90`) sets `closed = true`, clears `active`, and rejects `pendingShutdown`. During forced `explicit_cleanup` or normal `finish(...)` teardown, that would prematurely abort teardown waits, drop late `attempt_exited` frames over the socket, or fail `controller.shutdown()`. Treating `surface_closed` or `backend_disconnected` as confirmed exit would violate the separate child-and-host exit proof required by `doc/observability.md:163-169`.

### Verified claims and implicit dependencies

- **Held - sole lease consumer (`src/execution-backend/child-host-controller.ts:154-160`):** Verified via `rg -n "\.events\b" src/` (only other lease-event readers live in `src/execution-backend/testkit.ts`). The loop currently checks only `event.type === "exited"` with matching `surface.kind` and `surface.id` to resolve `hostExit`.
- **Held - readiness and attempt wait wiring (`src/runs/shared/external-execution.ts:296-302, 340-355, 466-507`):** `createExternalExecution` wraps `controller.ready` with a 30,000 ms default timeout, and `runAttempt` races `exitPromise` against `watcher.terminal`, `startDeadlineMs`, and abort signals, then awaits `exitPromise` again after `control.request("shutdown")`. Settling `controller.ready` or `exitPromise` settles callers immediately without waiting for timers.
- **Held - confirmed termination contract (`doc/observability.md:163-169`, `src/runs/shared/external-execution.ts:438, 461-464`):** Confirmed interruption and start-deadline teardown require both correlated child `attempt_exited` and matching host `exited`; neither `surface_closed` nor `backend_disconnected` is exit evidence, and unconfirmed termination appends `Process termination could not be confirmed; manual cleanup may be required.`.
- **Held - non-cmux local isolation (`src/runs/foreground/execution.ts:862`, `src/runs/background/subagent-runner.ts:940`):** Both runners instantiate `createExternalExecution` (and `createChildHostController`) only when `backendSelection.selection.kind === "external"`. Typical setups without an external multiplexer never enter these paths.
- **Held - `../pi-gauntlet` consumer contract (`../pi-gauntlet/extensions/phase-tracker.ts:131-165`, `../pi-gauntlet/package.json:67`):** `pi-gauntlet` inspects `subagent()` result entries (`details.results[].{ agent, exitCode, interrupted }`) and credits completion only when `exitCode === 0 && interrupted !== true`. Returning an unretryable `exitCode: 1` failure without setting `interrupted` to `true` (`undefined` in foreground, `false` in background) preserves `pi-gauntlet`'s completion, cadence, and interruption behavior with no cross-repo change.
- **Corrected - SPI event type name (`src/execution-backend/types.ts:56-65`, `ExecutionBackendEvent`):** The ticket's reporter note calls the union `ExecutionBackendFact`; the actual exported union is `ExecutionBackendEvent`, where every variant carries `surface: { kind, id }`, `surface_closed` carries `requested: boolean`, and `backend_disconnected` carries `reason: string`.
- **Corrected - `fail(cause)` routing and active `exited` (`src/execution-backend/child-host-controller.ts:83-90, 116-123`, `test/unit/execution-child-host-controller.test.ts:416-429`, `src/runs/shared/external-execution.ts:357-479`):** Existing tests intentionally deliver a post-ready `requested: true` `surface_closed` while idle (before `startAttempt`) and a matching `exited` while an attempt is active, then expect correlated `attempt_exited` and `shutdown_ack` to succeed; this matches Acceptance Criterion 2's exclusion of active `exited`. Calling `fail(cause)` directly on lease events would also clear `active` and reject `pendingShutdown` during core-initiated teardown, and an ordinary attempt rejection in `runAttempt` currently rethrows to `safeExternalFailure("attempt")` without clean disposal or the unconfirmed-termination warning.
- **Not checked - live external multiplexer adapter and staging trace:** Issue #92 records a static trace with no live external provider or staging capture available locally; verification relies on synthetic socket, session, and pushable lease-event unit tests plus the full local test suite.
- **Implicit dependencies traced:** Node v26.15.1 and `@earendil-works/pi-coding-agent` 1.5.0 installed in this reviewed checkout (issue #92 was originally reported against Pi 1.10.0); child-host launcher `ensureJitiCliPath` (`src/runs/shared/jiti-cli.ts:24-35, 60-69`); host frame producer (`src/execution-backend/child-host-runtime.ts:34-59`); synthetic controller, foreground, routing, and background external test fixtures (`test/unit/execution-child-host-controller.test.ts`, `test/unit/external-foreground-execution.test.ts`, `test/unit/foreground-execution-routing.test.ts`, `test/unit/background-external-attempt.test.ts`).
- **Related specs (context only):** Builds on `doc/specs/2026-10-29-gh-36-interrupt-child-teardown.md` (bounded interrupt teardown and separate child/host exit proof) and `doc/specs/2026-09-06-mux-execution-backends.md` (external execution backend architecture).

Framing: kept

## Acceptance criteria

Ticket #92, Acceptance Criteria, rows verbatim:

- [ ] When an external backend emits `exited` or `surface_closed` for the leased surface, or `backend_disconnected`, before `host_ready`, `createChildHostController` rejects `controller.ready` in response to that event without waiting for or advancing the ready timeout (default 30000 ms).
  in-scope
- [ ] While an attempt is active and the control socket remains open, when the backend emits an unexpected `surface_closed` for the leased surface (not initiated by `pi-cohort` during shutdown or cleanup) or `backend_disconnected`, the active attempt rejects in response to that event without waiting for or advancing `startDeadlineMs` or silence timers.
  in-scope
- [ ] Only a matching `exited` event resolves `hostExit`; `surface_closed` and `backend_disconnected` never count as confirmed host or child exit, and when teardown after a close or disconnect cannot confirm child exit, the existing unconfirmed-termination warning is preserved.
  in-scope
- [ ] Core-initiated pane closes and process exits arriving during normal `finish("delivered")`, `finish("retained")`, or forced interrupt/cleanup teardown do not prematurely abort teardown waits or raise spurious controller errors.
  in-scope

## Legs

### Leg: jjuraszek/pi-cohort
branch: fix/child-host-lease-events
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: env -u PI_CODING_AGENT_DIR npm run test:all
Rules: AGENTS.md
Rules: doc/observability.md
Rules: doc/agents-and-chains.md
Rules: .agents/skills/release/SKILL.md
Rules: README.md
Rules: CHANGELOG.md
Rules: doc/handoff-template.md
Rules: .pi/gauntlet.md
Rules: AGENTS.core.md
scope: AC 1, AC 2, AC 3, AC 4
design: src/execution-backend/child-host-controller.ts, src/runs/shared/external-execution.ts, src/runs/foreground/execution.ts, src/runs/background/subagent-runner.ts, doc/observability.md, CHANGELOG.md, test/unit/execution-child-host-controller.test.ts, test/unit/external-foreground-execution.test.ts, test/unit/foreground-execution-routing.test.ts, test/unit/background-external-attempt.test.ts

## Design

### 1. Controller lease-event handling and teardown boundary (`src/execution-backend/child-host-controller.ts`)

- Export `ChildHostLeaseError` extending `Error`, carrying a typed `kind: "exited" | "surface_closed" | "backend_disconnected"` so callers can distinguish post-dispatch lease loss from `ChildHostAttemptDispatchError` and format safe messages without inspecting raw backend strings.
- Add an idempotent `beginTeardown(): void` method to `ChildHostController`. Calling `beginTeardown()` sets an internal `teardown = true` flag that suppresses lease-induced rejections during core-initiated close or shutdown without closing the socket, clearing `active`, rejecting `pendingShutdown`, or stopping `lease.events`.
- Keep surface matching exact on both `event.surface.kind === lease.handle.surface.kind` and `event.surface.id === lease.handle.surface.id` via a local `matchesLeasedSurface(event)` predicate.
- Update the `lease.events` loop (`src/execution-backend/child-host-controller.ts:154-160`) to run until `disposed` or stream end and handle events as follows:
  1. **Host exit observation (all phases):** When `event.type === "exited"` and `matchesLeasedSurface(event)`, always call `resolveHostExit({ status: event.status, signal: event.signal })`. Never call `resolveHostExit` for `surface_closed`, `backend_disconnected`, `no_observed_activity`, `unknown`, or non-matching `exited`.
  2. **Pre-ready rejection (`!ready && !closed && !teardown`):**
     - `event.type === "exited"` with `matchesLeasedSurface(event)` -> reject `ready` immediately with `new ChildHostLeaseError("exited", "External host exited before becoming ready")` and run pre-ready socket/listener cleanup (`fail(cause)` is safe while `!ready` because neither `active` nor `pendingShutdown` exists, and `fail` leaves `lease.events` unstopped unless `dispose()` runs).
     - `event.type === "surface_closed"` with `matchesLeasedSurface(event)` -> reject `ready` immediately with `new ChildHostLeaseError("surface_closed", "External surface closed before host became ready")` and run pre-ready cleanup.
     - `event.type === "backend_disconnected"` (backend-wide for the lease, regardless of `event.surface`) -> reject `ready` immediately with `new ChildHostLeaseError("backend_disconnected", "External backend disconnected before host became ready")` and run pre-ready cleanup.
  3. **Active attempt rejection (`ready && active && !closed && !teardown && !pendingShutdown`):**
     - `event.type === "surface_closed"` with `matchesLeasedSurface(event)` (regardless of `event.requested`; the explicit teardown boundary, not `requested` alone, suppresses core-initiated closes during an active attempt) -> clear `active` and reject `active.reject(new ChildHostLeaseError("surface_closed", "External execution surface closed unexpectedly"))`. Do not set `closed`, do not reject `pendingShutdown`, do not resolve `hostExit`, and do not exit the `lease.events` loop.
     - `event.type === "backend_disconnected"` (backend-wide for the lease) -> clear `active` and reject `active.reject(new ChildHostLeaseError("backend_disconnected", "External execution backend disconnected"))`. Do not set `closed`, do not reject `pendingShutdown`, do not resolve `hostExit`, and do not exit the `lease.events` loop.
     - Matching `exited` while an attempt is active resolves `hostExit` only and does not reject `active` (preserving `test/unit/execution-child-host-controller.test.ts:416-429` and Acceptance Criterion 2).
     - Post-ready idle events (arriving after `host_ready` when no attempt is active) are not latched and do not reject subsequent `startAttempt` calls, preserving the existing idle `requested: true` fixture.
     - When `teardown` or `pendingShutdown` is active, `surface_closed` and `backend_disconnected` are suppressed from rejecting `active` or `pendingShutdown`, while matching `exited` continues resolving `hostExit`.

### 2. External execution owner teardown and curated error (`src/runs/shared/external-execution.ts`)

- Export `ExternalSurfaceLostError` extending `Error`, mirroring `ExternalStartDeadlineError` (`src/runs/shared/external-execution.ts:97`).
- Add a shared owner-level handler for pre-ready `ChildHostLeaseError` attached to the owner's `ready` promise (shared by `owner.ready` in foreground and `runAttempt`'s `await ready` in background):
  - Track host-exit observation from `controller.hostExit` (`hostExited` set true only when matching `exited` resolves `controller.hostExit`; matching `exited` remains the sole `hostExit` proof).
  - When `controller.ready` rejects with `ChildHostLeaseError`, settle once: call `controller.beginTeardown()`, run synchronous `controller.dispose()` guarded with `try/catch`, cache `interruptedFinish = { handle: controller.lease.handle, retained: true }` so any subsequent `finish("retained")` (unused foreground or used background) returns `{ handle, retained: true }` immediately without calling `controller.shutdown()`, waiting on `controller.hostExit`, or raising a finish error, start `void releaseObserver().catch(() => {})` once without awaiting it or adding a timer, and reject `ready` with `ExternalSurfaceLostError`.
  - Format the pre-ready `ExternalSurfaceLostError` message from static text keyed by `error.kind` (never echoing raw `event.reason`) and append `Process termination could not be confirmed; manual cleanup may be required.` whenever host exit was not confirmed (`surface_closed` and `backend_disconnected`).
  - In `runAttempt`'s outer `catch`, rethrow `ExternalSurfaceLostError` directly rather than wrapping it in `ExternalAttemptSetupError` so background startup lease loss enters the same curated runner branch as active lease loss.
- Call `controller.beginTeardown()` at the explicit teardown boundary before core-initiated waits, closes, or shutdowns:
  - on entry to `finalizeInterrupted()`, immediately after `acceptInterruption()` and before its first wait (`control.request("abort")`, `watcher.terminal`, `control.request("shutdown")`, final replay, `exitPromise`), so lease events during early interrupt waits never clear `active` or break late `attempt_exited` / matching `exited` collection;
  - at the start of `forceCleanup()` before `options.backend.close(controller.lease.handle, "explicit_cleanup")`;
  - at the start of `failStartDeadline()` before `options.backend.close(controller.lease.handle, "explicit_cleanup")`;
  - inside `finish(disposition)` after the `if (active)` and `if (interruptedFinish)` guards and before initiating `controller.shutdown()` or `options.backend.close(...)` (so an invalid `finish()` while busy cannot disarm active lease-loss detection).
- Add a local `failLeaseLoss(error: ChildHostLeaseError)` helper inside `runAttempt`, invoked when `error instanceof ChildHostLeaseError` and `interruptedAt === undefined` across all three active attempt wait points:
  1. the initial `Promise.race` `catch` block (`runAttempt` pre-terminal wait, `src/runs/shared/external-execution.ts:473`),
  2. the post-terminal pending `control.request("shutdown")` race (`src/runs/shared/external-execution.ts:489-493`) - extend that race to also race against lease-loss rejection from `exitPromise` so an unexpected `surface_closed` or `backend_disconnected` while `shutdownRequest` is still unresolved routes immediately to `failLeaseLoss` instead of stalling or being masked by a later write failure, while preserving `abort` / `interruptedAt` precedence and normal `proveControl(replayed, "shutdown")` evidence when shutdown succeeds, and
  3. the post-shutdown `exitPromise` `catch` block (`src/runs/shared/external-execution.ts:499`).
- Inside `failLeaseLoss(error: ChildHostLeaseError)`:
  - Call `controller.beginTeardown()`.
  - Wrap synchronous `watcher.close()` and `controller.dispose()` in separate `try/catch` guards so disposal errors cannot prevent recording state or throwing the curated error.
  - Record `disposed = true` and cache `interruptedFinish = { handle: controller.lease.handle, retained: true }` (reporting no completed explicit close, matching `doc/observability.md:169`, so subsequent and repeated `finish("retained")` calls return `{ handle, retained: true }` without waiting for close, exit evidence, or timers).
  - Start `void control.close().catch(() => {})` and `void releaseObserver().catch(() => {})` independently as detached best-effort operations with rejection handling; do not await either and do not add a timer before rejecting.
  - Throw `new ExternalSurfaceLostError([summary, "Process termination could not be confirmed; manual cleanup may be required."].join("\n"))` where `summary` is strictly static text based on `error.kind` (`"External execution surface closed unexpectedly."` for `"surface_closed"`, `"External execution backend disconnected."` for `"backend_disconnected"`). Because `ChildHostLeaseError` rejected `exitPromise` before correlated `attempt_exited`, child exit is unconfirmed and the warning is always included; raw `event.reason` is never echoed.
- When `interruptedAt !== undefined` during an interrupt, `finalizeInterrupted` owns cleanup and already preserves `Process termination could not be confirmed; manual cleanup may be required.` whenever correlated `attempt_exited` and matching `hostExit` are not both confirmed.

### 3. Foreground and background runners, non-cmux isolation, and `../pi-gauntlet` compatibility

- In `src/runs/foreground/execution.ts`:
  - In the `externalOwner` startup `catch` around `createExternalExecution` and `await externalOwner.ready` (`src/runs/foreground/execution.ts:875-878`), preserve `error.message` when `error instanceof ExternalSurfaceLostError` alongside `PiRuntimeLaunchError` instead of replacing it with `safeExternalFailure("startup")`.
  - In the `externalOwner` attempt `catch` block (`unretryable` assignment at `src/runs/foreground/execution.ts:918`), handle `error instanceof ExternalSurfaceLostError` alongside `ExternalStartDeadlineError`: set `unretryable = true`, `exitCode: 1`, `interrupted` unset, and preserve `error.message` without passing it through `safeExternalFailure("attempt")`.
- In `src/runs/background/subagent-runner.ts`, match `error instanceof ExternalSurfaceLostError` via the existing unretryable attempt branch alongside `ExternalStartDeadlineError` (catch variable `error`, extending the `startDeadlinePassed` branch at `src/runs/background/subagent-runner.ts:1051, 1059, 1129`): construct `run` with `exitCode: 1`, the existing non-interrupt representation (`interrupted: false`, never `true`), recovered pending usage, and the curated `error.message`; break out of the candidate loop to stop fallback and continue through common finalization (`modelAttempts`, output persistence, `executionSurface`, and `externalOwner.finish("retained")`). Do not early-return out of `runSingleStep` from the attempt catch.
- Leave all local (non-cmux) execution code paths untouched; neither `createExternalExecution` nor `createChildHostController` runs when `backendSelection.selection.kind !== "external"`.
- Preserve `../pi-gauntlet`'s `subagent()` result contract: an unexpected lease loss finishes with non-zero `exitCode: 1` and `interrupted !== true` (`undefined` in foreground, `false` in background), so `../pi-gauntlet/extensions/phase-tracker.ts:131-165` neither credits completion nor misclassifies the failure as a user interrupt.

### 4. Moving parts

- Remove: none.
- Add: `ChildHostLeaseError` class, `beginTeardown()` on `ChildHostController`, `matchesLeasedSurface` predicate, and scoped pre-ready/active/teardown `lease.events` handling in `src/execution-backend/child-host-controller.ts`.
- Add: `ExternalSurfaceLostError` class, shared owner-level pre-ready `ChildHostLeaseError` handler, `controller.beginTeardown()` calls at `finalizeInterrupted` entry, `forceCleanup`, `failStartDeadline`, and post-guard `finish`, pending-shutdown lease-loss race, and `failLeaseLoss` with guarded synchronous cleanup and detached best-effort `control.close()` / `releaseObserver()` in `src/runs/shared/external-execution.ts`.
- Add: `ExternalSurfaceLostError` branches beside `PiRuntimeLaunchError` (startup) and `ExternalStartDeadlineError` (attempt) in `src/runs/foreground/execution.ts`, and beside `ExternalStartDeadlineError` in `src/runs/background/subagent-runner.ts`.
- Add: `doc/observability.md` updates adding `backend_disconnected` to the not-exit-evidence list (`doc/observability.md:165`) and documenting that lease-loss settlement issues no explicit close and returns `{ handle, retained: true }` on `finish("retained")` (`doc/observability.md:169`), plus an `## [Unreleased]` entry in `CHANGELOG.md`.
- Add: unit tests in `test/unit/execution-child-host-controller.test.ts`, `test/unit/external-foreground-execution.test.ts` (including adding `beginTeardown()` to the fake `ChildHostController` literal in `harness()` at line 103), `test/unit/foreground-execution-routing.test.ts`, and `test/unit/background-external-attempt.test.ts`.

### 5. Paid and external actions

None. All implementation and verification runs execute locally (`env -u PI_CODING_AGENT_DIR npm run test:all`).

## Errors and edge cases

- **Non-matching surfaces:** `exited` and `surface_closed` with a different `surface.kind` or `surface.id` than `lease.handle.surface` are ignored in all phases and never resolve `hostExit` or reject `ready`/`active`.
- **`backend_disconnected` scoping and error redaction:** Treated as backend-wide for the lease regardless of `event.surface`; never resolves `hostExit`; raw `event.reason` is never copied into `ExternalSurfaceLostError` messages.
- **Pre-ready race and post-disposal events:** If `host_ready` already settled before a lease event arrives, pre-ready rejection does not run. If `controller.dispose()` ran before a lease event arrives, the loop exits and no rejection fires. Pre-ready `exited` resolves `hostExit` and rejects `ready` immediately; pre-ready `surface_closed` and `backend_disconnected` reject `ready` without resolving `hostExit`.
- **Active `exited`, `requested: true` closes, and post-ready idle window:** Once ready, matching `exited` resolves `hostExit` only (never rejects `active`). During an active attempt outside teardown, matching `surface_closed` rejects regardless of `event.requested` because the SPI's `requested` flag does not establish core ownership; the explicit teardown boundary suppresses core-initiated closes. Post-ready idle lease events arriving after `host_ready` when no attempt is active (including between `await ready` and `startAttempt` or between candidate attempts) remain outside this change and stay subject to existing socket-disconnect and attempt-deadline handling; no post-ready idle latch is added (preserving the existing idle `requested: true` test fixture).
- **Core-initiated teardown suppression:** `controller.beginTeardown()` is idempotent and invoked on entry to `finalizeInterrupted()` (after `acceptInterruption()`, before its first wait), at the start of `forceCleanup()` and `failStartDeadline()`, and inside `finish()` only after the busy and cached-result guards. While `teardown` or `pendingShutdown` is active, `surface_closed` (including `requested: false`) and `backend_disconnected` never reject `active` or `pendingShutdown`, while matching `exited` still resolves `hostExit` and late socket `attempt_exited` frames still settle `exitPromise`.
- **Unexpected active lease loss in all attempt windows:** Pre-terminal (`Promise.race`), pending shutdown request (`control.request("shutdown")` raced against lease rejection), and post-shutdown (`exitPromise`) paths all route `ChildHostLeaseError` through `failLeaseLoss` when `interruptedAt === undefined`, guarding synchronous disposal, caching `{ handle, retained: true }`, starting `control.close()` and `releaseObserver()` independently as detached best-effort operations without awaiting or adding timers, and surfacing `ExternalSurfaceLostError` with the unconfirmed-termination warning.
- **Pre-ready startup lease-loss settlement:** When `controller.ready` rejects with `ChildHostLeaseError`, `createExternalExecution`'s shared owner-level `ready` handler (used by both `owner.ready` and `runAttempt`'s `await ready`) enters teardown, runs guarded `controller.dispose()`, caches `{ handle, retained: true }` so subsequent `finish("retained")` settles immediately without awaiting `hostExit` or raising a finish error, initiates `releaseObserver()` once without awaiting it, and rejects with `ExternalSurfaceLostError` preserving curated startup text and the unconfirmed-termination warning when host exit was not confirmed (only matching `exited` resolves `hostExit`).
- **Non-cmux regression guard:** Local execution bypasses `createExternalExecution` and `createChildHostController`; existing local unit and integration tests continue to pass unchanged.

## Tests

- Pre-ready matching `exited`, matching `surface_closed`, or `backend_disconnected` rejects `controller.ready` immediately without advancing the 30,000 ms ready timeout, settles through both owner entry paths (`owner.ready` in foreground and `runAttempt` in background) and subsequent `finish("retained")` returning `{ handle, retained: true }` with no `exited` event, no timer advancement, no finish error, and the curated startup error including `Process termination could not be confirmed; manual cleanup may be required.` for close/disconnect without exit confirmation - `test/unit/execution-child-host-controller.test.ts`, `test/unit/external-foreground-execution.test.ts`, `test/unit/foreground-execution-routing.test.ts`, and `test/unit/background-external-attempt.test.ts`
- Non-matching `exited` or `surface_closed` (wrong `surface.kind` or `surface.id`) before or after `host_ready` never rejects `ready`/`active` or resolves `hostExit` - `test/unit/execution-child-host-controller.test.ts`
- Unexpected active `surface_closed` (including `requested: false` and `requested: true` outside teardown, while keeping the existing idle `requested: true` fixture) or `backend_disconnected` rejects the active attempt immediately across all active windows (before terminal output, while `control.request("shutdown")` is still unresolved, and during post-shutdown exit wait) without advancing `startDeadlineMs` or silence timers, does not block on never-settling `releaseObserver()` or `control.close()`, disposes cleanly so `finish("retained")` (and repeated `finish("retained")`, especially after disconnect) returns `{ handle, retained: true }` without error, and throws `ExternalSurfaceLostError` with static redacted text plus `Process termination could not be confirmed; manual cleanup may be required.` - `test/unit/execution-child-host-controller.test.ts` and `test/unit/external-foreground-execution.test.ts` (including adding `beginTeardown()` to the fake `ChildHostController` literal in `harness()` at line 103)
- Only matching `exited` resolves `hostExit`; `surface_closed` and `backend_disconnected` never confirm host or child exit, preserving `Process termination could not be confirmed; manual cleanup may be required.` on interrupt/start-deadline teardown and pre-ready or active lease loss - `test/unit/execution-child-host-controller.test.ts` and `test/unit/external-foreground-execution.test.ts`
- Core-initiated closes and disconnects after `beginTeardown()` (during early `finalizeInterrupted()` waits before `controller.shutdown()`/`forceCleanup()`, during `finish("delivered")`, `finish("retained")`, forced interrupt, or start-deadline cleanup) and active matching `exited` do not prematurely abort teardown waits, drop late `attempt_exited` or matching `exited`, or raise spurious errors, while an invalid `finish()` while busy does not disarm active lease-loss detection - `test/unit/execution-child-host-controller.test.ts` and `test/unit/external-foreground-execution.test.ts`
- Foreground and background runners surface `ExternalSurfaceLostError` as unretryable `exitCode: 1` without setting `interrupted` to `true` and with the curated message preserved; background `runSingleStep` tested with a second fallback candidate executes one attempt and continues through common finalization and `finish("retained")`; non-cmux local execution stays unchanged - `test/unit/foreground-execution-routing.test.ts`, `test/unit/background-external-attempt.test.ts`, and `env -u PI_CODING_AGENT_DIR npm run test:all`
- Live external multiplexer adapter (cmux) staging reproduction - none: no live provider or staging capture is available locally; verified through synthetic socket, session, and pushable lease-event fixtures

## Documentation impact

Evaluated against `documentation-impact.md`: `doc/observability.md` clears the materiality bar because it owns the persistent child-host lifecycle and termination contract (add `backend_disconnected` to the not-exit-evidence list and state that lease-loss settlement issues no explicit close and returns `retained: true`); `CHANGELOG.md` records the fix under `## [Unreleased]`; `doc/programmatic-api.md` is dropped because no `control` configuration key or default changes.

- Feature / user-facing docs introduced: none
- Materially amended existing docs: doc/observability.md, CHANGELOG.md
- Derived / memory docs invalidated: none

## Out of scope

- External multiplexer adapter implementations (cmux exit reporting, cross-adapter retention policy in mux #34, native/Windows/Zed parity).
- General silence or attention-tracking heuristics and `control` timeout defaults.
- Surface metadata propagation (#90) and model-fallback / generic error-redaction redesign (#91).
- Changes to the non-cmux local subprocess execution path or to `../pi-gauntlet`.
