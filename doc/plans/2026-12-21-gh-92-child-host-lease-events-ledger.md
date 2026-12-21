# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-92-child-host-lease-events.md`
base: 00ff78474f3ead0679a85d2bbc296dc818b6fbd7
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 274bd9546474ea96c4c6d9667538a20484c6e3c3

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 100 node --test --test-concurrency=1 --test-reporter=dot test/unit/execution-child-host-controller.test.ts test/unit/external-foreground-execution.test.ts test/unit/foreground-execution-routing.test.ts test/unit/background-external-attempt.test.ts; all four files passed; matching exit, close and backend disconnect reject readiness without advancing timers; both runners preserve the failure and retained finish |
| 2 | open | 0 | |
| 3 | open | 0 | |
| 4 | open | 0 | |

## Decisions

row 0 done | seeded 1 rows, closed 0 on baseline | row 1
row 1 done | Startup now fails immediately on matching host exit, surface closure or backend disconnect, and both runners preserve the failure without requesting a close. | Reuse ChildHostLeaseError and beginTeardown() in the controller and ExternalSurfaceLostError and UNCONFIRMED_TERMINATION in the execution owner for active loss.
