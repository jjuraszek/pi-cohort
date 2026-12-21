# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-92-child-host-lease-events.md`
base: 00ff78474f3ead0679a85d2bbc296dc818b6fbd7
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 3
allowance: 10
returned: 2 | home | b56c7a9c82fbc40f2008395fba053e795c258251

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 100 node --test --test-concurrency=1 --test-reporter=dot test/unit/execution-child-host-controller.test.ts test/unit/external-foreground-execution.test.ts test/unit/foreground-execution-routing.test.ts test/unit/background-external-attempt.test.ts; all four files passed; matching exit, close and backend disconnect reject readiness without advancing timers; both runners preserve the failure and retained finish |
| 2 | done | 1 | timeout -k 30 100 node --test --test-concurrency=1 --test-reporter=dot test/unit/execution-child-host-controller.test.ts test/unit/external-foreground-execution.test.ts test/unit/foreground-execution-routing.test.ts test/unit/background-external-attempt.test.ts; all four files passed; both close flags and backend disconnect reject with the socket open; all three attempt windows settle with frozen timers and stalled cleanup |
| 3 | done | 0 | timeout -k 30 100 node --test --test-concurrency=1 --test-reporter=dot test/unit/execution-child-host-controller.test.ts test/unit/external-foreground-execution.test.ts; both files passed; only matching exited resolves hostExit; unconfirmed startup, active loss, interrupt and deadline failures preserve the cleanup warning |
| 4 | done | 0 | timeout -k 30 100 node --test --test-concurrency=1 --test-reporter=dot test/unit/execution-child-host-controller.test.ts test/unit/external-foreground-execution.test.ts; both files passed; teardown precedes abort, cleanup and normal shutdown; close and disconnect preserve late child and host exit and shutdown acknowledgement |

## Decisions

row 0 done | seeded 1 rows, closed 0 on baseline | row 1
row 1 done | Startup now fails immediately on matching host exit, surface closure or backend disconnect, and both runners preserve the failure without requesting a close. | Reuse ChildHostLeaseError and beginTeardown() in the controller and ExternalSurfaceLostError and UNCONFIRMED_TERMINATION in the execution owner for active loss.
row 2 done | Active attempts fail immediately on unexpected pane closure or backend disconnect, even while the shutdown write is pending. | Reuse failLeaseLoss in external-execution.ts for detached cleanup and the harness control and watcher fields to test stalled disposal.
row 3 done | Verified that only matching host exit confirms host termination and that missing exit evidence preserves the manual cleanup warning. | nothing new to build on
row 4 done | Interrupt, cleanup and normal finish enter teardown before waiting, while a busy finish leaves active loss detection and later retained finish intact. | Reuse the teardown call trace in external-foreground-execution.test.ts to check ordering against abort, shutdown and backend close.
