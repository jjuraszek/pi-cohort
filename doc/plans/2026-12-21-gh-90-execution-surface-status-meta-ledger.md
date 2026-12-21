# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-90-execution-surface-status-meta.md`
base: 2655164b057f65d5e3059cca126c4684b3c52627
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | d55f183385bd52c8bb5e45509f85644d14ecdd27

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | failed | 1 | timeout -k 30 180 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/detached-external-orchestration.test.ts test/integration/background-external-execution.test.ts; timed out after 180 s; live interrupt and parallel steps lacked leased handles; live status write failure case failed before the background test file timed out |
| 2 | open | 0 | |
| 3 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | 1
row 1 failed | Added live handle and publication failure checks that failed before the background tests timed out after 180 s. | Keep these tests, publish the lease through all three onBackend adapters inside the attempt try, and run the files serially with a longer timeout.
