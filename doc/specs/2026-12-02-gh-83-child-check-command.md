# Check a running child with /child-check; the stop command becomes /child-interrupt

**Ticket:** [#83](https://github.com/jjuraszek/pi-cohort/issues/83)
**Goal:** While a child runs, `/child-check` asks the session's model what that child is doing and saves the answer as a short, formatted transcript card the calling agent never receives; the stop command is renamed `/child-interrupt` so both commands share the `/child-` prefix.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Date:** 2026-12-02
**Source bases:** pi-cohort `8e5ac37` (8.5.2); `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.5.0 (the worktree's `node_modules` copy, the declared peer minimum) and the installed pi 1.7.0 host, all read-only; installed pi-gauntlet, read-only.
**Predecessor:** `doc/specs/2026-11-11-gh-62-universal-child-stop-handle.md`, the `/interrupt-child` command name only.

## Problem

Ticket #83, "Ask what a running child is doing without stopping it or steering the parent". While a child runs, the user sees activity (current tool, recent output, token count, time since last activity) but gets no explanation and no judgment about whether the child looks stuck. A calling agent waiting on a foreground child does not answer; the only other move is `/interrupt-child <id>`, which stops the unfinished run. In the reported incident a status request got no reply and the user interrupted a plan-writing child after about 15 minutes.

User request, verbatim: "#83 both commands should be /child-interrupt and /child-check so the common prefix will be easy to filter and to remember. transcript card is normally readable from TUI? I need to make sure that output is normally foramtted md for this one".

The ticket names the new command `/check-child` and does not ask to rename `/interrupt-child`. The request changes both spellings; the rename is added surface relative to the ticket.

Answers given during the design discussion, verbatim:

| Question | Answer |
|---|---|
| What happens to the old name `/interrupt-child`? (remove it / keep a stub that points at the new name / keep it working as a second name) | "A, nobody relays on it yet so we can break" - removed outright, no stub, no alias |
| Where does a running child's evidence come from? (kept where each mode already has it / one event log for both modes) | "A, just make sure print message is never backtick block. it should be properly formatted msg readable by human and llm, on default it should be short" |
| Follow-up on the card's shape | "chase-bug has nice formatting and comms guidance for message of that kind" |
| Round 1 (structure, card, moving parts) and round 2 (errors, edges, tests, docs) | "A" and "A" - approved without correction |

Framing: kept

Corrected premises:

- The ticket says the card "reappears when the session is reopened". pi redraws only the active branch from the last compaction's first kept entry onward (`buildContextEntries()`, host `dist/core/session-manager.js:201-231`). A card older than a later compaction stays in the session file and is not redrawn, like every other transcript entry.
- Nothing records mid-run which backend a child runs on. `executionSurface` exists only on a finished result (`src/shared/types.ts:461`); neither the foreground stop-handle entry nor the background status step carries a backend field, and both modes show a child as running before backend selection finishes (`src/runs/foreground/subagent-executor.ts:2043-2045` with `src/runs/foreground/execution.ts:782-793`; `src/runs/background/subagent-runner.ts:2760-2784, 868-879`). Rows 1 and 10 need an explicit backend value (undecided, native, external) on both records; a missing value never means native.
- pi sends an unregistered slash command to the calling agent as a normal prompt (host `dist/core/agent-session.js:1704-1735`). After the rename a typed `/interrupt-child 3f9a1c` becomes a message to the calling agent. The user accepted this.

Not checked: the card drawn in a live terminal. Exercising the change waits for implementation; the design relies on pi mounting exactly the component a renderer returns and on tests that assert the drawn lines.

### Checked claims

| Claim | Lookup | Result |
|---|---|---|
| `/interrupt-child` is registered once, takes one token, and dispatches the `interrupt` tool action over the slash bridge | `src/slash/slash-commands.ts:561-590`, `src/slash/slash-bridge.ts:74-125` | held |
| Live occurrences of the literal `interrupt-child` outside `doc/specs` | `rg -n 'interrupt-child' -g '!doc/specs/**'` | `src/slash/slash-commands.ts:570,571,579`; `skills/pi-cohort/SKILL.md:77`; `README.md:211`; `doc/commands.md:16,20`; `test/integration/async-job-tracker.test.ts:293`; `test/integration/slash-commands.test.ts:867-1099`; history in `CHANGELOG.md` |
| Sibling repos name `/interrupt-child` in live docs | `rg 'interrupt-child'` in pi-gauntlet, pi-quiver, pi-condense | not found; two superseded pi-gauntlet specs only |
| Stop resolution crosses sessions and accepts run and nested ids; minimum four characters, exact id wins, several prefix matches is an error; completions start at six characters | `src/runs/background/run-id-resolver.ts:67-158` | held |
| `listStopTargets({ state, sessionOnly: true })` is the existing "this session" listing | `src/slash/slash-commands.ts:561-569`, `run-id-resolver.ts:80-87` | held: foreground controls, this session's `state.asyncJobs` (statuses from the tracker's cache), nested routes of this session; no disk inventory. The cache lags disk, a `refresh` call scans every session's runs (`run-id-resolver.ts:81-83`), the job map is emptied at session start (`src/extension/index.ts:534-549`), and `status.json` keeps the owning session in `sessionId` (`src/shared/types.ts:616`) |
| Stop targets tell foreground, background and nested apart | `run-id-resolver.ts:10-33` | held: `ResolvedStopTarget { kind, id, runId, name, label, state, owner }`; a nested run with its own status directory reports `owner.kind: "async"` under a run id that is not in `state.asyncJobs` |
| A command handler can read live child state without the slash bridge | `src/extension/index.ts:261-275, 481`; `doc/specs/2026-11-21-gh-80-slash-idle-copy-answers.md` | held: `registerSlashCommands(pi, state)` gets the copy's own `SubagentState`; with two loaded copies pi keeps commands from the copy that has the session |
| A foreground child's in-flight tool output is not retained | `src/runs/foreground/execution.ts:421-545`, `src/shared/types.ts:924-931` | held: `processLine` has no `tool_execution_update` branch; raw lines go only to the JSONL artifact, off by default. It tracks one current tool with no `toolCallId` and clears it on any `tool_execution_end` (`:454-490`), as the background step tracker does (`src/runs/background/subagent-runner.ts:1896-1921`) |
| Per-child foreground facts exist in memory | `src/shared/types.ts:230-255, 744-776`; `src/runs/foreground/attempt-finalization.ts:39-46` | held with a gap: `AgentProgress` holds task, current tool and start time, last activity, recent tools, recent output (50 lines); the stop-handle entry (`foregroundControls[].children`) holds agent, label, index, state, stop callback only. Progress leaves the run through `updateForegroundChild(owner, id, fields)`: four callers spread `progress[0]` into `fields` together with the status (`src/runs/foreground/subagent-executor.ts:1535, 2058`; `src/runs/foreground/chain-execution.ts:347, 1201`), every other call passes status-only fields, and the nested-route branch forwards every field to the nested event log (`src/runs/shared/nested-events.ts:78-90`) |
| A background run keeps the child's task and partial output mid-run | `src/runs/background/subagent-runner.ts:397-427, 1209`; parsed a real `events.jsonl` under `~/.pi/agent/pi-cohort/async-subagent-runs/` (670 lines, 437643 bytes, one child, 9 tool calls) | held: every child stdout event is appended with `subagentStepIndex` (the step's flat index), `subagentAgent`, `observedAt`; the task is the first `message_end` with `message.role: "user"`; 18 `tool_execution_update` lines; 574 of 670 lines are `message_update`. The status step has no task field. One `events.jsonl` per run is shared by all its steps (`:925-935`), so a later step's task event can lie past any head window |
| Partial tool output events are snapshots, not deltas | `node_modules/@earendil-works/pi-coding-agent/docs/json.md:106-113`; `dist/core/tools/bash.js:180-194`; the same log | held for the built-in bash tool only: `{ type: "tool_execution_update", toolCallId, toolName, args, partialResult }`; `partialResult.content` is `[{ type: "text", text }]`, empty on the first event; bash sends the cumulative output per `toolCallId`. The doc says whether an update replaces or extends an earlier one depends on the tool's result contract, so no blanket rule holds |
| A command can call the session's model | `dist/core/extensions/types.d.ts:244-246`, `dist/core/model-registry.d.ts:25-50`, `examples/extensions/qna.ts:80-99` (1.5.0; same signature in 1.7.0) | held: `ctx.model` may be undefined; `ctx.modelRegistry.complete(model, { systemPrompt, messages }, { signal })` returns an assistant message with `stopReason` |
| A saved transcript entry with its own renderer stays out of model input | `types.d.ts:1277, 1295` (1.5.0), `1307, 1325` (1.7.0); `examples/extensions/entry-renderer.ts` | held: `pi.appendEntry(customType, data)` plus `pi.registerEntryRenderer(customType, (entry, { expanded }, theme) => Component)`; "Custom entries do not participate in LLM context" |
| The card can draw formatted Markdown | `dist/modes/interactive/components/custom-entry.js:12-56`; `src/tui/render.ts:8-9, 1078, 1151` | held with a condition: pi mounts exactly the component the renderer returns, with no default formatting; `Markdown` from `@earendil-works/pi-tui` with `getMarkdownTheme()` is what child results already use |
| How a code block and headings draw | `node_modules/@earendil-works/pi-tui/dist/components/markdown.js:395-417, 448-469` | a `code` token (fenced or indented) is drawn between visible backtick-fence lines, whatever syntax produced it: a tilde fence and a fence or indented block inside a blockquote or list item count too; heading levels 1 and 2 draw as styled titles, level 3 and deeper keep their `###` prefix |
| How plain text draws | `node_modules/@earendil-works/pi-tui/dist/components/text.js:57-69` | `Text` keeps ANSI sequences in its drawn lines; one 8,000-character line wraps to 100 rows at width 80 |
| Command tests can stub the model call | `test/integration/slash-commands.test.ts:132-153`, `test/support/mock-pi.ts` | held: the test builds `ctx` by hand with a `modelRegistry` object; mock children run scripted steps with delays. `test/integration/async-job-tracker.test.ts:233-238` builds `pi` as a plain object with no catch-all, so it needs every `pi` method the extension calls at load |
| The check's own model cost reaches the session cost total | `src/extension/index.ts:502`, `doc/observability.md:31-37` | not wired; out of scope |
| This repo already registers an entry renderer | `rg 'registerEntryRenderer' src` | not found: this is the first; existing entry type names are `pi-cohort:execution-report:v1` and `pi-cohort:structured-output-reask` |

## Acceptance criteria

Ticket #83, "Acceptance criteria", rows verbatim:

- [ ] Bare `/check-child` reports on every inspectable running child in the current session, whether only foreground children are running while the calling agent waits, only background children are running, or both: one labeled section per child, saying what the child is doing and giving an explicitly labeled assessment (progressing, stuck, repeating, or evidence insufficient). It leaves out nested and external-backend children.
  in-scope
- [ ] `/check-child <id>` gives the same report for that one child, and `/check-child <id> <question>` answers the question about that child's activity. A question requires a child id; the command does not accept a question about all children at once.
  in-scope
- [ ] No mode sends a message to a child, stops it, or adds anything to what the calling agent's model receives; a fixture child checked mid-run still returns its known result.
  in-scope
- [ ] The report is a session-saved transcript entry with its own renderer: it appears as a card while the checked child is still running, stays in scrollback, reappears when the session is reopened, and is never sent to the calling agent's model.
  in-scope
- [ ] Each child's section shows observed facts separately from the model's interpretation: child id and agent, foreground or background, state, current tool and how long it has been running, time since last activity, and the output the in-flight tool has printed so far.
  in-scope
- [ ] The model input contains each checked child's assigned task, its recent activity, and the same observed facts; a foreground fixture child and a background fixture child that print progress lines before finishing each show those lines in both the facts and the model input.
  in-scope
- [ ] When state is missing, history was truncated, or a child ends during the check, that child's section says so instead of presenting its answer as complete.
  in-scope
- [ ] With no inspectable running child, bare `/check-child` says so without a model call.
  in-scope
- [ ] When arguments are present the first token is a child id. `/interrupt-child`'s prefix and ambiguity rules apply only to children of the current session, and an id that belongs only to another session is treated as unknown; tab completion lists only inspectable children; an unknown id displays the eligible ids without a model call; run ids are not accepted.
  in-scope
- [ ] A child the command cannot inspect (nested, or on an external execution backend) gets a reply saying it is not supported, without a model call.
  in-scope
- [ ] The model call uses the session's current model; when no model is selected or the assessment fails for any child, the command reports the error for each affected child, keeps the assessments that succeeded, and leaves every child run unaffected.
  in-scope
- [ ] `doc/commands.md` and the README command list describe the command and its modes.
  in-scope

## Legs

### Leg: jjuraszek/pi-cohort
branch: gh-83-child-check-command
contract:
- create: git worktree add .worktrees/<name> -b <branch>
- destroy: git worktree remove .worktrees/<name> && git worktree prune
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: `(cd <worktree> && env -u PI_CODING_AGENT_DIR npm run test:unit)` and `(cd <worktree> && npm run test:integration)` (AGENTS.md Testing; the overrides file has no `## verification` section and there is no `piGauntlet.verifyBeforeShip`); ship via `/skill:release` (overrides `# gauntlet` `## ship`)
Rules: AGENTS.md
Rules: AGENTS.core.md
Rules: README.md
Rules: CHANGELOG.md
Rules: doc/agents-and-chains.md
Rules: doc/observability.md
Rules: doc/handoff-template.md
Rules: .pi/gauntlet.md
Rules: .agents/skills/release/SKILL.md
Rules: scripts/check-agents-core.mjs
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6, AC 7, AC 8, AC 9, AC 10, AC 11, AC 12
design: owns `src/slash/child-check.ts`, `src/runs/shared/child-snapshot.ts`, `src/tui/child-check-card.ts`, the edits to `src/slash/slash-commands.ts`, `src/extension/index.ts`, `src/shared/types.ts`, `src/runs/foreground/execution.ts`, `src/runs/foreground/subagent-executor.ts`, `src/runs/foreground/chain-execution.ts`, `src/runs/shared/nested-events.ts`, `src/runs/background/subagent-runner.ts`, the tests, `doc/commands.md`, `README.md`, `skills/pi-cohort/SKILL.md`, `CHANGELOG.md`; a user types `/child-check` while children run and gets a saved card, and `/child-interrupt <id>` stops a child as `/interrupt-child <id>` did.

## Design

### Reading of the ticket rows

- Every `/check-child` in the rows reads `/child-check`; every `/interrupt-child` reads `/child-interrupt` (user request).
- Row 4, "reappears when the session is reopened": the entry is saved in the session file and redrawn on reopen within the range pi redraws, which is the active branch from the last compaction's first kept entry onward.
- Rows 8, 9 and 10, "says so", "displays the eligible ids", "gets a reply": these replies are `ctx.ui.notify` notices, as the stop command's usage reply is. Only a report covering at least one child is a saved card.
- Row 1, "explicitly labeled assessment": the label is one of exactly four values - `Progressing`, `Stuck`, `Repeating`, `Evidence insufficient`.
- Rows 1 and 10, external-backend children: a child counts as native only once its own record says so. While its backend selection is pending it is neither checked nor called unsupported: the bare command skips it and an explicit id gets a routing-pending notice.

### Commands

`/child-interrupt <id>` is `/interrupt-child <id>` under a new name: same handler, same completions, same id rules, same `interrupt` tool action over the slash bridge. Its description and usage text name `/child-interrupt`. `/interrupt-child` is not registered; no stub, no alias. The `interrupt` tool action and `subagent({ action: "interrupt", id })` are unchanged.

`/child-check` has three modes:

| Typed | Result |
|---|---|
| `/child-check` | one card with a section for every eligible child |
| `/child-check <id>` | one card with that child's section |
| `/child-check <id> <question>` | one card with that child's section, where the model answers the question instead of giving a labeled assessment; the question is every character after the first token, trimmed |

The handler reads its own copy's `SubagentState` directly and never uses the slash bridge: the check is not a `subagent` tool action, so nothing about it enters the tool description the calling agent's model receives. It calls no stop callback, writes no control file, and sends no message to a child or to the conversation.

### Target selection

The session's child targets come from two listings:

- Foreground and nested children: the `kind: "child"` targets of `listStopTargets({ state, sessionOnly: true })`.
- Background children: a read-only inventory in `src/runs/shared/child-snapshot.ts`. It covers the runs in `state.asyncJobs` plus every run directory under the async roots whose `status.json` names the current session in `sessionId`, so a child still running detached after the session was reopened is listed. It reads each `status.json` fresh at command time and ignores both the tracker's cached status and the stop command's cached inventory. It never calls `listStopTargets` with `refresh` (that scan crosses sessions) and never the status path that reconciles or kills descendants (`src/runs/background/run-status.ts`). Every step of such a run is a background child; its state and backend come from the fresh read, also when the first listing reports the same child.

Each child target is classified:

| Class | Rule |
|---|---|
| direct | a foreground-owned child of the first listing, or a step of an inventory run |
| nested | every other child target |
| backend | `undecided`, `native` or `external`, recorded on the child's own record apart from its progress (foreground: the stop-handle child; background: the status step). A record with no value is `undecided` |
| eligible | direct, backend `native`, state `running` |

- Bare `/child-check` checks every eligible child. A direct child that the fresh read shows as ended, external or undecided is skipped.
- With an id: at least four characters; an exact id among the session's child targets wins; otherwise the id is a prefix matched against the session's child targets, and several matches are an ambiguity. Run ids, ids of other sessions, and ids that match nothing are unknown. A resolved child that is ended, external or undecided gets its notice (Errors and edge cases) and no model call.
- Completions list eligible children only, from the same two listings, as `<prefix> <agent>` or `<prefix> <agent> - <label>`, where the prefix is `uniqueStopPrefix` computed against the session's child targets; a child that only its full id distinguishes is omitted, as in the stop command's completions.

### Snapshot

`src/runs/shared/child-snapshot.ts` exports one snapshot shape and one function per mode. A snapshot holds: id, agent, mode (`foreground` or `background`), state, task, the selected in-flight tool call (name and start time), last-activity time, recent tool calls, recent output lines, the selected call's output so far, and a list of notes naming anything missing, cut or partial.

Tool calls in flight, both modes: start, update and end events are correlated by `toolCallId`. A call is open from its start until its own end; the end of one call leaves the others open. The selected call is the open call that sent the most recent update, or, when no open call has sent one, the open call that started last. Tool name, start time and output all come from the selected call. A new attempt of the same child starts with no open calls, so a call of an earlier attempt is never selected.

Partial results, both modes: what one `tool_execution_update` carries depends on the tool's result contract.

| Contract | Tools | Handling |
|---|---|---|
| cumulative | a tool named `bash`: the built-in, or an extension replacement registered under that name. Child events carry the tool's name and not its source, so the check cannot tell the two apart and treats a replacement as keeping the built-in's contract | the latest event's text replaces the earlier text |
| incremental | a tool whose contract is documented as extending earlier updates; none is identified at the source bases | each event's text is appended, within the limits below |
| unknown | every other tool | the latest event's text is kept, and a note says it is the tool's latest partial result and may not be everything the call has printed |

Foreground source: the child's latest progress snapshot, kept on its stop-handle entry.

- `processLine` in `src/runs/foreground/execution.ts` keeps the open calls in the live attempt state, keyed by `toolCallId`: name, start time, time of the last update, retained output. It gains a `tool_execution_update` branch that joins the text blocks of `partialResult.content`, applies the contract's handling, keeps the limits below and records a cut. A `tool_execution_end` removes only its own call. The progress record's current tool, its start time and the in-flight output are those of the selected call.
- A partial-output event fires no update of its own. What it captured leaves the run with the existing activity timer and the regular lifecycle updates (tool start and end, message end), so a chatty call adds no full result snapshot per event.
- The existing recent-history cuts (`src/runs/foreground/execution.ts:118-124, 508-524`: a result trimmed to its last lines, lines evicted above 50) set a flag on the progress record when they drop anything.
- `updateForegroundChild` in `src/runs/shared/nested-events.ts` gains an explicit optional progress snapshot. The four foreground progress callers (`src/runs/foreground/subagent-executor.ts:1535, 2058`; `src/runs/foreground/chain-execution.ts:347, 1201`) pass it, the function keeps it on the child's stop-handle entry, and a status-only call leaves the stored snapshot in place. The snapshot, the in-flight output with its flags, and the backend value are never part of the nested event payload.
- Backend: a foreground stop-handle child starts as `undecided`. `runSync` gains an owner callback that its backend-selection branch (`src/runs/foreground/execution.ts:782-793, 862`) calls with `native` or `external` as soon as the selection returns, before the external owner is created and before a native attempt starts. The four `runSync` callers (`src/runs/foreground/subagent-executor.ts:1499, 2078`; `src/runs/foreground/chain-execution.ts:311, 1165`) wire it to set the value on the stop-handle child. When a retry selects the backend again, the value returns to `undecided` until the new selection is published.
- A running native foreground child with no progress snapshot on its entry yet produces a snapshot whose notes say its progress is not recorded yet.

Background source: the run's `status.json` and `events.jsonl` in the job's `asyncDir`, read fresh at check time. The check never calls the status path that reconciles or kills descendants (`src/runs/background/run-status.ts`).

- State, the selected call's name and start time, last activity, recent tools and recent output come from the child's status step.
- The runner's step tracker (`src/runs/background/subagent-runner.ts:1896-1921`) correlates calls by `toolCallId` under the rule above and writes the selected call's name, start time and `toolCallId` on the status step with its regular status writes.
- The task: the runner saves the resolved task on the child's status step when the step starts. When that field is absent, the task is the first `message_end` event with `message.role: "user"` and the child's `subagentStepIndex`, searched in the first 256 KB of the event log.
- The in-flight output comes from the last 512 KB of the event log: the `tool_execution_update` events that carry the child's `subagentStepIndex` and the status step's selected `toolCallId`, handled per the contract. The call's start event need not lie in the window, because name and timing come from the status step. An update of any other call, including an ended call or a call of an earlier attempt, is never used. With no selected call on the status step there is no in-flight output. A partial first line of the window is discarded.
- The existing recent-history cuts (`src/runs/background/subagent-runner.ts:264-271, 1923-1926, 1956-1960`) set a flag on the status step when they drop anything.
- Backend: a status step is written as `undecided` when it starts running. `SingleStepContext` gains a callback that the leaf's backend-selection branch (`:868-879, 940`) calls with `native` or `external` before the external owner is created and before a native attempt starts. Each of the three `runSingleStep` call sites (`:2309, 2610, 2783`) wires it to set the value on its status step and write the status file. When a retry selects the backend again, the value returns to `undecided` until the new selection is published.
- An unreadable status file, an unreadable event log, a task found neither on the status step nor in the first window, a selected call with no update in the last window, and an incremental call whose earlier updates lie outside the last window each add a note; the snapshot keeps what was read.

Limits in both modes: the in-flight output is the last 50 lines and at most 8,000 characters; anything dropped adds the note that earlier output was cut. A recent-history cut flag adds the note that earlier recent activity was cut. The limits bound what is read and kept, never what a run does.

What the limits do not cover: the task is kept whole in the snapshot, the saved entry and the model input. Recent tool calls and recent output lines keep the retention their producers already apply (recent output is at most 50 lines of any length). The in-flight limits and the collapsed preview's cap apply to neither, and the expanded card draws everything the entry saved. This spec adds no size limit for them.

### Model call

One call per checked child, in parallel, with `ctx.modelRegistry.complete(ctx.model, { systemPrompt, messages }, { signal })`. Each call has a 60-second limit through its abort signal.

The user message holds, in plain labeled text: the child's task, the observed facts exactly as the card states them (id, agent, mode, state, current tool and how long it has run, time since last activity), the recent tool calls, the recent output lines, the in-flight tool's output so far, every note, and the question when one was typed.

The system prompt tells the model:

- it is reading a snapshot and can change nothing;
- write for a reader who has neither the code nor the run open, in whole everyday sentences, and say that something is unknown when the evidence does not show it;
- no code blocks, no headings, no lists, no `->` chains, no colon-prefixed labels;
- without a question: first line is exactly one of `Progressing`, `Stuck`, `Repeating`, `Evidence insufficient`, followed by at most two sentences that say what the child is doing and why the label fits;
- with a question: answer it in at most four sentences, with no label line.

Reply handling: the text blocks are joined. Every fence delimiter line is dropped: a line whose text, after any blockquote markers, list markers and whitespace, starts with three or more backticks or tildes. Without a question the first line is matched case-insensitively against the four labels and taken out of the text as the label; when it names none, the label is `Evidence insufficient` and a note says the reply named no label. What remains is saved as prose and drawn as literal paragraph text (Card), so no indentation, quote marker, list marker or `#` in it can become a code block or a heading. A `stopReason` of `error` or `aborted`, a thrown error, an empty reply, and the 60-second limit each become that child's error sentence; the other children keep their results. The renderer does not cut model text; its length is bound by the prompt.

After the calls return, the command re-reads each checked child's state. Background: a fresh read of `status.json`. Foreground: the command keeps the stop-handle child record it selected for the whole check, because the executor writes the terminal state on that record (`src/runs/foreground/subagent-executor.ts:2115-2118`) and then removes the run's control from the live map (`:2612-2624`); the end state is read from the kept record. When the control is gone and the kept record shows no terminal state, the end state is unknown. A child that is no longer running gets the note that it ended during the check, with its end state or that the end state is unknown, and that the assessment describes the earlier snapshot.

While the calls are in flight the command shows one status line under the key `child-check` and clears it when it finishes.

### Saved entry

One `pi.appendEntry("pi-cohort:child-check:v1", data)` per command run that checked at least one child:

| Field | Meaning |
|---|---|
| `checkedAt` | time of the snapshot, ms since epoch |
| `question` | the typed question, absent without one |
| `children[]` | one item per checked child, in listing order |
| `children[].id`, `agent`, `mode`, `state` | identity and observed state at the snapshot |
| `children[].idPrefix` | the display prefix resolved at check time: `uniqueStopPrefix` against the session's child targets, or the full id when only the full id distinguishes the child. Every redraw uses it |
| `children[].tool`, `toolRunningMs` | the in-flight tool and how long it had run; absent between tools |
| `children[].idleMs` | time since last activity; absent when not recorded |
| `children[].output` | the in-flight tool's output lines, after the limits |
| `children[].recentOutput` | the recent output lines, as their producer retained them |
| `children[].recentTools` | recent tool calls as lines |
| `children[].task` | the assigned task; absent when it could not be read |
| `children[].notes` | whole sentences naming what is missing, cut, or changed during the check |
| `children[].label` | one of the four labels; absent with a question or an error |
| `children[].text` | the model's assessment or answer |
| `children[].error` | the error sentence when the assessment failed or no model is selected |

### Card

The card is the repo's first saved transcript entry with a renderer. `src/tui/child-check-card.ts` exports the renderer; `src/extension/index.ts` registers it with `pi.registerEntryRenderer`.

Shape and register follow the pi-gauntlet chase-bug verdict report (`skills/chase-bug/reference/verdict-report.md`, sections Shape, Register, Caps and lists), restated here as the card's own rules:

- Fixed headings in a fixed order per child: `# <agent> <saved display prefix>`, `## Observed`, then `## Assessment`, or `## Question` and `## Answer` when a question was typed. The expanded view adds `## Task` and `## Recent tool calls` between `## Observed` and the last section. Only heading levels 1 and 2 are used, because pi draws deeper levels with their hashes.
- One short paragraph per section, in whole everyday sentences for a reader who has neither the code nor the run open. Unknowns are stated as unknown. No `->` chains and no colon-prefixed evidence labels.
- The card never draws a code block, and only the card's own sections get heading styling. Headings and code-authored sentences go through the `Markdown` component with `getMarkdownTheme()`; values interpolated into code-authored sentences (agent, tool name, state) are Markdown-escaped. The model's text is drawn as literal paragraph text: it is never parsed for Markdown blocks, so a fence, an indented or quoted block, or a heading-like line in it draws as the words the model wrote. Tool output, recent output, recent tool calls, the task and the typed question are drawn as plain dimmed text, their printable characters exactly as recorded, and never parsed as Markdown.
- No captured text reaches the terminal raw. On every draw, before styling, each untrusted displayed field (agent, label, tool name, tool output, recent output, recent tool calls, task, question, model text, error sentence) has its terminal escape sequences and control characters removed or shown in a visible encoding; printable text and line boundaries are kept. A card redrawn from a saved entry goes through the same step.
- Short by default: the default view shows the observed sentences, an output preview, and the assessment or answer. The preview is the last three lines of the in-flight output, or of the recent output when no in-flight output is saved, cut further to three wrapped display rows at the current width; when lines or rows are held back, one sentence says that expanding shows the rest. pi's expand key shows every saved in-flight output line, every saved recent output line, the recent tool calls and the task.

`## Observed` is written by code from the entry: the check time (`checkedAt`, as local date and time), mode and state at that time, the in-flight tool and how long it had run (or that no tool call was in flight), how long before the check the last activity was (or that it is not recorded), then one sentence per note. Every relative time is worded against the check time, never against the time of drawing. The output follows the paragraph: recent output and in-flight output are two groups, each introduced by its own code-authored sentence, and never merged. `## Assessment` is the label in bold followed by the model's text; an error replaces both with the error sentence. With a question, `## Question` shows the typed question and `## Answer` the model's text; an error replaces the text under `## Answer`, while `## Question` and the observed facts stay.

A default card for one child (shown as a quote; the card itself has no quote marks):

> # implementer 3f9a1c
>
> ## Observed
>
> Checked on 2026-12-02 at 14:32:07. Foreground child, running at that time. Its bash call had run for 4m 12s. Last activity was 38s before the check.
>
> The bash call had printed this so far.
>
> PASS test/unit/render.test.ts
> RUN test/integration/slash-commands.test.ts
>
> ## Assessment
>
> **Progressing.** It is running the integration tests after the unit tests passed, and output is still arriving.

### Moving parts

Remove:

- the `interrupt-child` registration, description and usage text in `src/slash/slash-commands.ts`
- the old spelling in `README.md`, `doc/commands.md` and `skills/pi-cohort/SKILL.md`
- the old spelling in `test/integration/slash-commands.test.ts` and `test/integration/async-job-tracker.test.ts`

Add:

- `child-interrupt` in `src/slash/slash-commands.ts`: same handler, completions and id rules
- `src/runs/shared/child-snapshot.ts`: the snapshot shape, the read-only background inventory, the foreground reader, the background reader with its two bounded reads of the event log
- `src/slash/child-check.ts`: the `child-check` command, its completions, target selection, the notices, the prompt, the model calls, reply handling, the re-read, the lifetime guard, the save; registered from `registerSlashCommands`
- `src/tui/child-check-card.ts`: the entry renderer with its terminal-control cleanup; registered in `src/extension/index.ts`
- `src/extension/index.ts`: the renderer registration; `session_shutdown` invalidates the instance's outstanding checks
- `src/runs/foreground/execution.ts`: open-call tracking by `toolCallId`; the `tool_execution_update` branch; the recent-history cut flag; the backend callback in the selection branch
- `src/runs/shared/nested-events.ts`: `updateForegroundChild` takes the optional progress snapshot, keeps it on the stop-handle entry, and keeps it and the backend value out of the nested event payload
- `src/runs/foreground/subagent-executor.ts`, `src/runs/foreground/chain-execution.ts`: the four progress callers pass the snapshot; the four `runSync` callers wire the backend callback
- `src/shared/types.ts`: on `AgentProgress`, the in-flight output with its call's `toolCallId`, its cut flag and its partial-result flag, and the recent-history cut flag; on the stop-handle entry (`SubagentState.foregroundControls[].children`), the progress snapshot and the backend value; on the status step (`AsyncStatus.steps[]`), the backend value, the task, the selected call's `toolCallId` and the recent-history cut flag; the saved entry's type
- `src/runs/background/subagent-runner.ts`: the backend callback on `SingleStepContext` and its wiring at the three `runSingleStep` call sites; the task on the status step; open-call tracking by `toolCallId`; the recent-history cut flag
- saved entry type `pi-cohort:child-check:v1`
- tests: `test/unit/child-snapshot.test.ts`, `test/unit/child-check-card.test.ts`, `test/integration/child-check.test.ts`; the plain `pi` mock in `test/integration/async-job-tracker.test.ts` gains `registerEntryRenderer`
- docs: the `/child-check` row and paragraphs in `doc/commands.md`, the README command paragraph, the `## [Unreleased]` entry in `CHANGELOG.md` (new command; breaking rename, with `(#83)`)

supersedes `doc/specs/2026-11-11-gh-62-universal-child-stop-handle.md`, the `/interrupt-child` command name only: its `/interrupt-child <id>` section and every other rule of that spec stand under the name `/child-interrupt`.

### Paid and external actions

None. Every test stubs the model call, so approving this spec authorizes no paid or external action.

## Errors and edge cases

Replies that save no card and make no model call, each one `ctx.ui.notify` notice:

| Case | Notice says |
|---|---|
| bare command, no eligible child | no inspectable child is running |
| one token, shorter than four characters | the id is too short |
| one token that matches no child target of this session (unknown id, run id, another session's id) | no child of this session matches, followed by the eligible ids as `<prefix> <agent>`, or that none is running |
| a first token that resolves to no child of this session, with more text after it (a question typed without a valid id; the first token may be shorter than four characters) | a question needs a child id, followed by the eligible ids as `<prefix> <agent>`, or that none is running |
| id prefix matches several child targets of this session, with or without a question after it | the id is ambiguous, with the matches as `<prefix> <agent>` |
| id resolves to a nested child | nested children are not supported |
| id resolves to a child on an external backend | children on an external backend are not supported |
| id resolves to a direct child whose backend is still undecided | the child is still being routed to a backend, and to try again |
| id resolves to a direct child that is not running (pending or ended) | the child's state, and that the command reports on running children |

For a background child these rows are decided from the fresh read, not from a cached status.

Cards that say what they lack:

- No model selected: the card is saved with each child's observed facts, and each child's error sentence says no model is selected. No model call is made.
- The model call fails or passes 60 seconds for one child: that child's section carries the error sentence, under `## Answer` when a question was typed; the other sections keep their assessments.
- The reply names none of the four labels: shown as `Evidence insufficient` with the note that the reply named no label.
- The child ends during the check: `## Observed` says so with the end state, or that the end state is unknown when the foreground control is gone and no terminal state was recorded, and that the assessment describes the child as of the snapshot.
- Missing state (no progress snapshot yet, unreadable status file or event log, task neither on the status step nor in the first window, selected call with no update in the last window): the note names what is missing, in the card and in the model input.
- Cut output: the note says earlier output was cut.
- Cut recent history: the note says earlier recent activity was cut, in the card and in the model input.
- A tool with an unknown partial-result contract: the note says the output shown is the tool's latest partial result and may not be everything the call has printed.

Other edges:

- The session or the extension instance goes away while the model is answering: `session_shutdown` invalidates every outstanding check of that instance, and the command also compares `state.currentSessionId` before the calls and before the save for a change within one instance. An invalidated or mismatched check drops its result silently. Every step after an await (the save, a notice, clearing the status line) first checks that the instance that started the check is still live, so a replaced or reloaded instance that kept the same session id touches no stale context.
- A card older than a later compaction is not redrawn on reopen.
- Several tool calls in flight in one child: the snapshot shows the name, start time and output of one call, the open call that sent the latest update, or the open call that started last when none has sent one. The end of another call changes nothing for it.
- A chatty tool: each partial-output event is captured in the live attempt state and published with the activity timer and the regular lifecycle updates, never as one full update per event.
- One very long output line: the collapsed preview stops at three wrapped rows and says that expanding shows the rest.
- A typed `/interrupt-child <id>` after this change reaches the calling agent as a normal message and stops nothing.

## Tests

- Row 1: with a foreground fixture child running, with a background fixture child running, and with both, bare `/child-check` saves one entry with one section per child and a label from the four; a nested child, an external-backend child and a child whose backend is undecided are absent - `test/integration/child-check.test.ts`
- Row 2: `/child-check <id>` saves one section; `/child-check <id> <question>` puts the question in the model input and saves an answer with no label; a question without an id produces the question-needs-an-id notice with the eligible ids and no model call, for a short first word (`is it stuck`) and a long one (`what is it doing`); a lone short token still gets the too-short notice and an ambiguous prefix followed by a question the ambiguity notice - `test/integration/child-check.test.ts`
- Row 3: a check mid-run emits no slash-bridge request, calls no stop callback, sends no conversation message, and the fixture child returns its known result - `test/integration/child-check.test.ts`
- Row 4: the command saves through `pi.appendEntry` under `pi-cohort:child-check:v1` while the child is still running and the extension registers a renderer for that type - `test/integration/child-check.test.ts`; an entry serialized to JSON and read back draws the same lines - `test/unit/child-check-card.test.ts`
- Row 5: the drawn lines hold the saved display prefix, agent, check time, mode, state, tool with running time, time since last activity worded against the check time, and the output lines under the observed title, and the label and model text under the assessment title - `test/unit/child-check-card.test.ts`; the facts come out of a progress snapshot and out of a status file plus event log - `test/unit/child-snapshot.test.ts`
- Row 6: a foreground and a background fixture child each print progress lines before finishing; those lines appear in the saved entry's recent output and in the stubbed model's input, with the task and recent activity, also when the check runs while no tool call is in flight - `test/integration/child-check.test.ts`; the drawn card shows the recent output under the observed title, apart from in-flight output - `test/unit/child-check-card.test.ts`
- Row 7: notes for a missing progress snapshot, an unreadable status file, an unreadable event log, a task found neither on the status step nor in the first window, a selected call with no update in the last window, cut in-flight output, cut recent history (clipping of completed activity tested apart from clipping of the in-flight call), and the latest-partial-result note for an unknown contract - `test/unit/child-snapshot.test.ts`; a child that ends while the stubbed model is answering gets the ended-during-check note with its end state, also after its foreground control was removed, and with an unknown end state when no terminal state was recorded - `test/integration/child-check.test.ts`
- Row 8: bare command with nothing eligible produces the notice, zero model calls, no saved entry - `test/integration/child-check.test.ts`
- Row 9: exact id, unique prefix, ambiguous prefix, too-short id, unknown id with the eligible ids listed, a run id, and another session's background child id; completions list eligible children only; after a reopen, a same-session background job found only on disk is listed and a foreign session's job on disk is not; a cached status that disagrees with disk loses to disk - `test/integration/child-check.test.ts`
- Row 10: a nested child id and an external-backend child id each produce the not-supported notice, zero model calls; an id whose backend is undecided produces the routing-pending notice, zero model calls - `test/integration/child-check.test.ts`
- Row 11: the stubbed model receives `ctx.model`; with no model the card holds the facts and the no-model error per child; with one failing call of two, one section holds the error and the other its assessment; both fixture children return their known results - `test/integration/child-check.test.ts`
- Row 12 - none: documentation is checked at the conformance review.
- The card draws no code block: a model reply containing a backtick fence, a tilde fence, a quoted fence, an indented block nested in a quote and a heading-like line, and tool output and a task containing Markdown characters, produce drawn lines with no code block, no heading styling outside the card's own sections, and the tool output's printable characters exactly as printed; the card's headings draw without hashes - `test/unit/child-check-card.test.ts`
- Terminal controls: output, a task and model text containing an ANSI clear-display sequence and control characters draw without them, with printable text and line boundaries kept, before and after a saved-entry round trip - `test/unit/child-check-card.test.ts`
- Short by default: the default view shows three output lines of five; a single 8,000-character line is cut to three wrapped rows at width 80 with the sentence that expanding shows the rest; the expanded view shows every saved line, the recent tool calls and the task - `test/unit/child-check-card.test.ts`
- Reopened card: an entry drawn with no live targets shows its saved display prefix, including a full id; a question-mode error draws under the answer title with the question and the observed facts kept - `test/unit/child-check-card.test.ts`
- A reply naming no label is saved as `Evidence insufficient` with its note; a 60-second overrun is saved as that child's error - `test/integration/child-check.test.ts`
- The session changes while the stubbed model is answering: nothing is saved; the extension instance is shut down or replaced under the same session id while the stubbed model is answering: nothing is saved and the invalidated context receives no save, notice or status-line call - `test/integration/child-check.test.ts`
- Tool-call capture, foreground and background: start A, start B, update A, end B leaves A selected with A's name, start time and output; a bash update replaces the earlier text; an unknown-contract update keeps the latest text with its note; the output trims to 8,000 characters with the cut flag and clears when its own call ends; an incremental stream is tested once the contract table lists one - `test/unit/child-snapshot.test.ts`
- Background tail: a last window that holds updates of the selected call but not its start still yields the output; updates of an ended call and of an earlier attempt are ignored - `test/unit/child-snapshot.test.ts`
- Background task: a later chain step whose task event lies outside the first window gets its task from the status step; with the field absent the first-window search is used - `test/unit/child-snapshot.test.ts`
- Foreground publishing: a check read mid-run, while the child stays active, sees the captured in-flight output without one full update per partial-output event - `test/integration/child-check.test.ts`
- Backend value: a foreground child and a background step carry `undecided` while selection is held pending, `external` before the external owner is created, and `native` before a native attempt starts; a check typed in each interval gets the routing-pending notice, the not-supported notice, or a card - `test/integration/child-check.test.ts`
- `/child-interrupt` passes the existing stop cases and completions; `interrupt-child` is not registered - `test/integration/slash-commands.test.ts`, `test/integration/async-job-tracker.test.ts`
- A card older than a later compaction is not redrawn - none: pi's behavior, not this change's.

## Documentation impact
- Feature / user-facing docs introduced: none
- Materially amended existing docs: `doc/commands.md` - Direct commands: the `/child-check` row with its three modes, what it reads, what it never does, its notices and limits, and `/interrupt-child` renamed to `/child-interrupt` (communication contract, operations); `README.md` - the command paragraph: both commands under the `/child-` prefix (communication contract); `CHANGELOG.md` - `## [Unreleased]`: the new command and the breaking rename (communication contract)
- Derived / memory docs invalidated: none

The materiality bar is `documentation-impact.md`.

## Out of scope

- Checking nested children and children on external execution backends (ticket).
- A setting that names a cheaper model for the check (ticket).
- Stuck detection that runs without the user asking (ticket).
- A stub or alias for `/interrupt-child`.
- Adding the check's own model cost to the session's cost total.
- Checking finished children or children of other sessions.
- Redrawing a card that lies before a later compaction.
- A hard length cap on the model's text in the renderer.

## Open questions

- The card has not been seen in a live terminal before implementation. The design assumes the `Markdown` component draws the card as it draws child results; the card tests assert the drawn lines.
