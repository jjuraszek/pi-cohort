# Ledger - loop engine
**Spec:** `doc/specs/2026-12-02-gh-83-child-check-command.md`
base: fe68005b2ae971ee51909b4fbeb91e4edfafcebb
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 9
allowance: 10
returned: 12 | home | 9b85952b654eacdd96223593844977c4e2ee8979

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 4 passed; foreground, background and mixed checks saved one assessment per running native child |
| 2 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 5 passed; id selected one child and only a valid id admitted a question |
| 3 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 7 passed; all three modes saved mid-run without a bridge request, stop callback or conversation message, and the fixture returned its known result |
| 4 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/child-check-card.test.ts test/integration/child-check.test.ts; 10 passed; the registered entry type saved mid-run and redrew identical collapsed and expanded lines after a JSON round trip |
| 5 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/child-snapshot.test.ts test/unit/child-check-card.test.ts test/integration/child-check.test.ts; 13 passed; a live foreground check saw the latest of 20 partial results, and the background snapshot read only the selected step and call |
| 6 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts test/unit/child-snapshot.test.ts test/unit/child-check-card.test.ts; 14 passed; foreground and background checks included the task and progress output during a tool call and after it ended |
| 7 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/child-snapshot.test.ts test/integration/child-check.test.ts; 14 passed; checks reported missing evidence, clipped history and a child's known or unknown end state |
| 8 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 4 passed; empty session notified without a call or entry |
| 9 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 6 passed; completion and id resolution used fresh session-owned steps, not cached state |
| 10 | done | 0 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 5 passed; nested, external and routing-pending ids got distinct notices without model calls |
| 11 | done | 1 | timeout -k 30 60 node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/child-check.test.ts; 12 passed; model absence, provider failure and timeout produced per-child errors; both live children returned their expected results |
| 12 | done | 1 | timeout -k 30 10 python3 -c 'assert all(token in open(doc).read() for doc in ("README.md", "doc/commands.md") for token in ("`/child-check`", "`/child-check 3f9a1c`", "`/child-check 3f9a1c Is it still testing?`", "`/child-interrupt 3f9a1c`"))'; both guides show all three check modes and the stop command; 51 slash-command and async tracker tests passed |

## Decisions
row 0 done | seeded 1 rows, closed 0 on baseline | row 8
row 1 done | Bare /child-check assesses each running native child in the session and saves one labeled result per child. | Reuse listCheckTargets and snapshotChild for targeted checks and richer activity evidence.
row 8 done | An empty session gets a notice without a model call or saved entry. | nothing new to build on
row 2 done | An id selects one assessment, and a question after a valid id gets an unlabeled answer. | Use the saved question field in the card renderer to distinguish answers from assessments.
row 10 done | Checking a nested or external child explains why it is unsupported, while a child still being routed gets a retry notice. | Reuse the mixed-child fixture to exercise routing notices without starting child processes.
row 9 done | Id lookup and completion use this session's child ids and prefer fresh background status, including after a reopen. | Use the disk-only job fixture to check reports against current status without populating the tracker.
row 3 done | All three check modes saved results in a file-backed session without steering the caller or interrupting the live fixture child. | Reuse the live executor fixture in child-check.test.ts to inspect foreground activity before the child finishes.
row 4 done | Child checks now draw a formatted transcript card from the saved entry, with the same output when reopened. | Use ChildCheckEntry and the draw fixture in child-check-card.test.ts to verify new snapshot fields without a live child.
row 5 done | The card shows the selected tool call's timing and output under Observed, separate from the model's assessment, for foreground and background children. | Extend child-snapshot.test.ts to check missing or clipped evidence using its foreground progress and background event-log fixtures.
row 6 done | Foreground and background checks give the model the assigned task, recent activity and the same observations the card shows, even between tool calls. | Use formatChildObservations to show new snapshot notes in both the card and the model input.
row 7 done | Child checks now report missing evidence, distinguish clipped history from clipped tool output, and say when a child ended while the model was answering. | Use appendRecentOutput in both runners to keep the same history limits and record when either limit drops lines.
row 11 done | Child checks use the session model and save errors per child, even when a provider ignores the deadline, without losing other assessments or changing either child's result. | Use the parallel fixture in child-check.test.ts to exercise mixed assessment outcomes while both children run.
row 12 done | Both guides now show how to check every running child, inspect one by id, ask about its activity, or stop it with the renamed /child-interrupt command. | Use the examples in doc/commands.md as the reference for check modes, notices and output limits.
amended | 1 item(s) | Bash output classified by tool name
