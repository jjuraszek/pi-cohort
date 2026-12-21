# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-90-execution-surface-status-meta.md`
base: 2655164b057f65d5e3059cca126c4684b3c52627
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 1
allowance: 10
returned: seed | home | 91c203582108c9d1692f81cfae27a1b013f9a946

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | open | 0 | timeout -k 30 180 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/detached-external-orchestration.test.ts; 16 passed, 1 failed; running step lacks executionSurface for the leased interrupt--worker-0 handle |
| 2 | open | 0 | |
| 3 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | 1
