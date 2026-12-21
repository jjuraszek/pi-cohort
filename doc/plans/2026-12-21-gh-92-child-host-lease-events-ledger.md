# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-92-child-host-lease-events.md`
base: 00ff78474f3ead0679a85d2bbc296dc818b6fbd7
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 1
allowance: 10
returned: seed | home | d5537e8e7a1be9a0e45d10ef3d5634103d7d1bc8

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | open | 0 | timeout -k 30 60 node --test test/unit/execution-child-host-controller.test.ts; 30 passed, 3 failed; readiness did not reject by the next turn after exited, surface_closed or backend_disconnected |
| 2 | open | 0 | |
| 3 | open | 0 | |
| 4 | open | 0 | |

## Decisions

row 0 done | seeded 1 rows, closed 0 on baseline | row 1
