# Commands

Exact slash-command syntax, plus a prompt cookbook. Most day-to-day use doesn't
need this - see the README's "Try this first" for the plain-language path.
Back to [README](../README.md).

## Direct commands

| Command | Description |
|---|---|
| `/run <agent> [task]` | Run one agent; omit the task for self-contained agents |
| `/chain agent1 "task1" -> agent2 "task2"` | Run agents in sequence |
| `/parallel agent1 "task1" -> agent2 "task2"` | Run agents in parallel |
| `/run-chain <chainName> -- <task>` | Launch a saved `.chain.md` or `.chain.json` workflow |
| `/cohort-doctor` | Show read-only setup diagnostics |
| `/child-check [id [question]]` | Assess every inspectable running child, assess one by id, or answer a question about that child |
| `/child-interrupt <id>` | Stop the child or run whose row starts with this id, including its subtree |

Launch commands validate agent names locally, support tab completion, and send results back into the conversation.

### Check a running child

`/child-check` checks every direct foreground and background child running on the native backend in this session. Use `/child-check 3f9a1c` for one child or `/child-check 3f9a1c Is it still testing?` for an answer instead of an assessment. A question needs a child id, not a run id. Type an exact id or a unique prefix of at least four characters. Tab completion suggests only inspectable children.

The command reads foreground progress from memory and background progress from the run's status and event files. The session's current model receives each checked child's task, recent activity and in-flight tool output. The saved transcript card separates those observations from the model's answer or assessment (Progressing, Stuck, Repeating or Evidence insufficient). Checking never messages or stops the child, and the card never enters the calling agent's model input.

The preview shows up to three lines of output in at most three wrapped rows. Expand the card for the task, recent tools and all saved output; in-flight output retains at most the last 50 lines and 8,000 characters. The card notes missing or cut evidence and whether a child ended during the check. If no model is selected or one assessment fails or times out after 60 seconds, that child's section keeps the observations and shows the error. Reopening the session redraws cards on the active branch within the history pi still displays after compaction.

With nothing to check, the command shows a notice instead of saving a card or calling the model. An unknown id lists eligible ids; an ambiguous prefix lists its matches. A nested child, an external-backend child or a child not running gets a notice instead of an assessment. If backend selection is still in progress, try again after routing finishes.

### Stop a child or run

`/child-interrupt` takes exactly one id or id prefix, at least four characters long: `/child-interrupt 3f9a1c`. Use the six-character id at the start of the target's row. A child id stops that child and its subtree; a run id stops the whole run and its subtree. The same resolver reaches foreground, background, and nested targets, including while the calling agent waits. No argument or more than one argument prints `/child-interrupt <id>` and the running stop ids, and stops nothing.

Tab completion lists this session's running foreground children, tracked background steps, and nested children on authorized or retained routes; it omits a child that only its full id distinguishes from another recorded id; that child is still running and stops when you type its full id. Each suggestion shows `<id> <agent>` or `<id> <agent> - <label>` and inserts the shortest unique prefix starting at six characters, distinguishing it from all recorded run and child ids, including settled ones; it never inserts a full UUID. Background children of other sessions resolve when typed but are not listed. Rows and session names keep exactly six characters even on a collision; use completion or a longer prefix from the ambiguity error.

The command reports the tool's response through `ctx.ui.notify`, including lifecycle and resolution errors. A background request acknowledges delivery to the runner; any later descendant signaling failure appears in the paused result and `status` as `Stop of <stop id> is incomplete.` It does not send a conversation message or steer the calling agent. Foreground parallel siblings finish and their outputs return with the stopped child marked `INTERRUPTED`; see the [foreground](programmatic-api.md#foreground-stop-by-id) and [background](programmatic-api.md#background-stop-by-id) result contracts.

### Per-step tasks

Use `->` to separate steps and give each step its own task:

```text
/chain scout "scan the codebase" -> planner "create an implementation plan"
/parallel scanner "find security issues" -> reviewer "check code style"
```

Both double and single quotes work. You can also use `--` as a delimiter:

```text
/chain scout -- scan code -> planner -- analyze auth
```

Steps without a task inherit behavior from the execution mode. Chain steps get `{previous}`, the prior step's output. Parallel steps use the first available task as a fallback.

```text
/chain scout "analyze auth" -> planner -> worker
# scout gets "analyze auth"; planner gets scout output; worker gets planner output
```

For a shared task, list agents and place one `--` before the task:

```text
/chain scout planner -- analyze the auth system
/parallel scout reviewer -- check for security issues
```

### Inline per-step config

Append `[key=value,...]` to an agent name to override defaults for that step:

```text
/chain scout[output=context.md] "scan code" -> planner[reads=context.md] "analyze auth"
/run scout[model=anthropic/claude-sonnet-4] summarize this codebase
/parallel reviewer[skills=code-review+security] "review backend" -> reviewer[model=openai/gpt-5-mini] "review frontend"
```

| Key | Example | Description |
|---|---|---|
| `output` | `output=context.md` | Write results to a file. For `/chain` and `/parallel`, relative paths live under the chain directory; for `/run`, relative paths resolve against cwd. |
| `outputMode` | `outputMode=file-only` | Return only a concise file reference for saved output instead of the full saved content. Requires `output`; default is `inline`. |
| `reads` | `reads=a.md+b.md` | Read files before executing. `+` separates multiple paths. |
| `model` | `model=anthropic/claude-sonnet-4` | Override model for this step. |
| `skills` | `skills=planning+review` | Override injected skills. `+` separates multiple skills. |
| `progress` | `progress` | Enable progress tracking. |

Set `output=false`, `reads=false`, or `skills=false` to disable that behavior explicitly. Do not use `output=false` for file-only returns; use `outputMode=file-only` with an `output` path.

### Background and forked runs

Add `--bg` to run in the background:

```text
/run scout "audit the codebase" --bg
/chain scout "analyze auth" -> planner "design refactor" -> worker --bg
/parallel scout "scan frontend" -> scout "scan backend" --bg
```

Add `--fork` to start each child from a real branched session created from the parent's current leaf:

```text
/run reviewer "review this diff" --fork
/chain scout "analyze this branch" -> planner "plan next steps" --fork
/parallel scout "audit frontend" -> reviewer "audit backend" --fork
```

You can combine them in either order:

```text
/run reviewer "review this diff" --fork --bg
/run reviewer "review this diff" --bg --fork
```

Background runs are detached. If the parent agent has other independent work, it should keep working. If it has nothing useful to do until the background result arrives, it should end the turn instead of running sleep or status-polling loops. Pi will deliver the completion when the run finishes.

The `oracle` and `worker` builtins are designed for an explicit decision loop. A typical pattern is to ask `oracle` for diagnosis and a recommended execution prompt, then only run `worker` after the main agent approves that direction.

## Clarify and launch UI

Programmatic single, parallel, and sequential chain calls launch directly by default. Set `clarify: true` to preview and edit before execution; chains containing parallel steps skip the UI. Slash commands launch directly.

Common clarify keys:

- `Enter` runs in the foreground, or in the background if background is toggled on
- `Esc` cancels or backs out
- `up down` moves between steps or tasks
- `e` edits the task/template
- `m` selects a model
- `t` selects thinking level
- `s` selects skills
- `b` toggles background execution
- `w` edits output/write behavior where supported
- `r` edits reads where supported
- `p` toggles progress tracking where supported

Picker screens use `up down`, `Enter`, `Esc`, and type-to-filter. The full-screen editor supports word wrapping, paste, `Esc` to save, and `Ctrl+C` to discard.

## Prompt cookbook (appendix)

Everyday phrasing beyond the README's headline examples. All of these are ordinary Pi requests - Pi decides whether to call `subagent`, which agent to use, and whether a chain or parallel run makes sense.

```text
Ask oracle for a second opinion on my current plan. Challenge assumptions and tell me what I might be missing.
```

```text
Use oracle to help solve this hard bug. Have it inspect the code and propose the best next move before we edit anything.
```

```text
Run parallel reviewers on this diff. I want one focused on correctness, one on tests, and one on unnecessary complexity.
```

```text
Have worker implement this approved plan. Afterward, run parallel reviewers, summarize their feedback, and apply the fixes that make sense.
```

```text
Run a review loop on this change until reviewers stop finding fixes worth doing, with a max of 3 rounds.
```

```text
Use scout to understand the auth flow, then have planner turn that into an implementation plan.
```

| Want | Ask naturally |
|---|---|
| Get a second opinion | "Ask oracle to review this plan and challenge assumptions." |
| Solve a hard problem | "Use oracle to investigate this bug before we edit." |
| Review a diff | "Use reviewer to review this diff." |
| Run parallel reviewers | "Run reviewers for correctness, tests, and cleanup." |
| Implement then review | "Implement this, then review it." |
| Review until clean | "Run a review loop on this change with a max of 3 rounds." |
| Execute a plan carefully | "Have worker implement this approved plan, then run reviewers and apply the feedback." |
| Scout before planning | "Use scout to inspect the auth flow before planning." |
| Run in the background | "Run this in the background." |
| Browse agents | "Show me the available subagents." |
| Use a saved workflow | "Run the review chain on this branch." |
| See running work | "Show active async runs." |
| Check setup | "Check whether subagents are configured correctly." |
