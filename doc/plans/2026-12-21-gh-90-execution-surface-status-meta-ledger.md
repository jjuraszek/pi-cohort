# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-90-execution-surface-status-meta.md`
base: 2655164b057f65d5e3059cca126c4684b3c52627
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 4
allowance: 10
returned: 2 | home | c4d969a9a0b75531793f4e2b839d31abd173eb5d

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 2 | timeout -k 30 420 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test --test-concurrency=1 test/integration/detached-external-orchestration.test.ts test/integration/background-external-execution.test.ts; 59 passed, 0 failed; live status matched external handles and omitted native ones; publication failure launched no attempt and released the unused host once |
| 2 | done | 1 | timeout -k 30 420 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test --test-concurrency=1 test/unit/stale-run-reconciler.test.ts test/integration/async-status.test.ts test/integration/detached-external-orchestration.test.ts test/integration/background-external-execution.test.ts; 101 passed, 0 failed; sequential and parallel status matched settled results including explicit cleanup and finish failures; stale repair preserved unknown dispositions and matched child IDs across empty groups |
| 3 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | 1
row 1 failed | Added live handle and publication failure checks that failed before the background tests timed out after 180 s. | Keep these tests, publish the lease through all three onBackend adapters inside the attempt try, and run the files serially with a longer timeout.
row 1 done | Published the leased handle before the first external attempt in sequential and parallel background steps, preserving the resolved task and native status. | Assign the settled ExecutionSurfaceResult directly to the step's executionSurface field typed as ExecutionSurfaceState in src/shared/types.ts.
row 2 done | Background status now records each finished step's handle and retention outcome, and stale repair keeps the live handle when no child result matches. | Enable artifacts in the launch, publish and finish failure cases in test/integration/background-external-execution.test.ts to compare metadata with status and notifications.
