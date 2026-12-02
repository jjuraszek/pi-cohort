# Ledger - loop engine
**Spec:** `doc/specs/2026-12-02-gh-83-child-check-command.md`
base: fe68005b2ae971ee51909b4fbeb91e4edfafcebb
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 10709dea0fbb17a0dda5e097f93747b295674823

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 4 passed; foreground, background and mixed checks saved one assessment per running native child |
| 2 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 5 passed; id selected one child and only a valid id admitted a question |
| 3 | open | 0 | |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | |
| 7 | open | 0 | |
| 8 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 4 passed; empty session notified without a call or entry |
| 9 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 6 passed; completion and id resolution used fresh session-owned steps, not cached state |
| 10 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 5 passed; nested, external and routing-pending ids got distinct notices without model calls |
| 11 | open | 0 | |
| 12 | open | 0 | |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | row 8
row 1 done | Bare /child-check assesses each running native child in the session and saves one labeled result per child. | Reuse listCheckTargets and snapshotChild for targeted checks and richer activity evidence.
row 8 done | An empty session gets a notice without a model call or saved entry. | nothing new to build on
row 2 done | An id selects one assessment, and a question after a valid id gets an unlabeled answer. | Use the saved question field in the card renderer to distinguish answers from assessments.
row 10 done | Checking a nested or external child explains why it is unsupported, while a child still being routed gets a retry notice. | Reuse the mixed-child fixture to exercise routing notices without starting child processes.
row 9 done | Id lookup and completion use this session's child ids and prefer fresh background status, including after a reopen. | Use the disk-only job fixture to check reports against current status without populating the tracker.
