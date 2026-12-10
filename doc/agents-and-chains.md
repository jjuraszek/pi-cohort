# Agents and chains

Reference for authoring, overriding, and discovering pi-cohort agents and saved
chains. Back to [README](../README.md).

## Builtin agents in plain English

| Agent | Use it when you want... |
|---|---|
| `scout` | Fast local codebase recon: relevant files, entry points, data flow, risks, and where another agent should start. |
| `planner` | A concrete implementation plan from existing context. It should read and plan, not edit code. |
| `worker` | Implementation work, including approved oracle handoffs. It edits files, validates, and escalates unapproved decisions instead of guessing. |
| `reviewer` | Code review and small fixes. It checks the implementation against the task/plan, tests, edge cases, and simplicity. |
| `context-builder` | A stronger setup pass before planning: gathers code context and writes handoff material such as `context.md` and `meta-prompt.md`. |
| `oracle` | A second opinion before acting. It challenges assumptions, catches drift, and recommends the safest next move without editing. |
| `delegate` | A lightweight general delegate when you want a child agent that behaves close to the parent session. |
| `monitor` | Watching a job you already started (async run dir, PID, log, or probe command). Reports progress deltas on a cadence (default 15m) and flags stalls; read+bash tools, `completionGuard: false`. |

A simple rule of thumb: use `scout` before you understand the code, `planner` before a bigger change, `worker` to implement, `reviewer` to check, and `oracle` when the decision itself feels risky. Pair every long-running async job with a `monitor` dispatch so stalls and crashes surface without polling.

## Changing a builtin agent's model

Builtin agents inherit the parent session's current model and thinking level by default. This keeps new installs from depending on a provider you may not have configured. If you want a role to use a specific model, set an override instead of copying the bundled agent file.

Resolution per dispatch, first defined wins:

| Field | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| model | explicit `model`: task or step, then its parallel group, then the call | agent `model` after `agentOverrides` merge | parent session model as `provider/id` | none - no `--model`, child pi uses its `defaultModel` |
| thinking | agent `thinking` after `agentOverrides` merge | parent session thinking level | none - no suffix | - |

The same order applies in foreground and background runs, including static and fanout groups in saved `.chain.json` files. In a batch, a child whose `model` is missing, empty, or not a string inherits the nearest non-empty model string from its group or the call. Without a group or call default, inheritance leaves even a non-string child value unchanged. Inheritance does not trim strings, so a whitespace-only model counts as non-empty.

`model: false` / `thinking: false` in a builtin override clear the pin, so the agent inherits. There is no setting for "use pi's default model": pin a model to diverge from the parent. Values are captured at dispatch; a running async job does not follow a later `/model` switch, and a resume of an unpinned agent picks up the parent's then-current values. A parent model unavailable to the child (missing key, or an extension provider excluded by an agent's `extensions:` setting) fails like an explicitly pinned unknown model; `fallbackModels` behavior is unchanged.

Before a child starts, the parent checks each `provider/id` candidate (the model, then `fallbackModels`). If the parent knows the provider but lacks a credential, it skips the candidate even if the child's `extensions:` or `settings` supply a key. It keeps the candidate if its whole id matches an available model's raw id, ignoring case and the candidate's thinking suffix. Bare ids and providers unknown to the parent pass unchecked. If the parent skips every candidate for a task, that task fails without starting a child: `Model <provider/id> has no usable credential` or `Models <a>, <b> have no usable credential`; a background call returns the error instead of starting its runner.

For one run, put the override in the command:

```text
/run reviewer[model=anthropic/claude-sonnet-4:high] "Review this diff"
```

For a persistent override, edit settings. This example pins the reviewer everywhere, adds a backup model for provider failures, and keeps the other builtins on the parent session's model:

```json
{
  "subagents": {
    "agentOverrides": {
      "reviewer": {
        "model": "anthropic/claude-sonnet-4",
        "thinking": "high",
        "fallbackModels": ["openai/gpt-5-mini"]
      }
    }
  }
}
```

Use `~/.pi/agent/settings.json` for a user override or `.pi/settings.json` for a project override. The same `agentOverrides` block can change `tools`, `skills`, inherited context, prompt text, or disable a builtin. If you want a totally different agent, create a user or project agent with the same name; for normal tweaks, prefer overrides.

## Agents and chains: discovery and precedence

Agents are markdown files with YAML frontmatter and a system prompt body. They define the specialist that will run in the child Pi process.

Agent locations, lowest to highest priority:

| Scope | Path |
|---|---|
| Builtin | `<agent-dir>/extensions/pi-cohort/agents/` |
| User (global) | `~/.agents/*.md` |
| User (pi profile) | `<PI_CODING_AGENT_DIR>/agents/*.md` |
| Project (legacy) * | `<level>/.agents/*.md` |
| Project (preferred) * | `<level>/.pi/agents/*.md` |
| Project (configured) * | Top-level `*.md` in that level's `subagents.agentDirs`, in array order |

\* Project roots are discovered at every level from cwd up to the git root, not just the repo root - see the walk description below.

Discovery reads each root **flat** (top-level `*.md` only), the two user roots are ordered `~/.agents < <PI_CODING_AGENT_DIR>/agents`, and `SKILL.md` is never loaded as an agent.

`<PI_CODING_AGENT_DIR>` defaults to `~/.pi/agent` when the env var is unset (see [`PI_CODING_AGENT_DIR`](configuration.md#pi_coding_agent_dir)). Setting it relocates the pi profile root but does **not** sandbox discovery - `~/.agents` is always scanned as the lowest-priority user layer regardless.

Project agents are discovered by walking from cwd up to the git root and aggregating every level that contains `.pi` or `.agents`. Nearest level wins name collisions. When not inside a git repo, discovery falls back to the single nearest project root (no walk).

Discovery rules:

- **Flat only.** Only top-level `*.md` files in each root are loaded. Subdirectories (`skills/`, `chains/`, or any nesting) are never scanned for personas.
- **`SKILL.md` is excluded** by name - a skill manifest carries `name` + `description` frontmatter but is not an agent.
- **`.chain.md` / `.chain.json` files do not define agents.**
- **Collisions resolve by priority:** project levels are walked cwd -> git root; nearest level wins. Within a level, configured `agentDirs` beat `.pi/agents`, which beats `.agents`; later array entries win. Every nearer level's directories beat every farther level's directories, configured or default. Any project level beats the user roots (`~/.agents`, `<PI_CODING_AGENT_DIR>/agents`) and builtins.
- **Settings merge:** `settings.json#subagents` layers these 17 keys: `disableBuiltins`, `agentOverrides`, `executionBackend`, `asyncByDefault`, `forceTopLevelAsync`, `defaultSessionDir`, `maxSubagentDepth`, `control`, `parallel`, `chain`, `worktreeSetupHook`, `worktreeSetupHookTimeoutMs`, `worktreeTeardownHook`, `worktreeTeardownHookTimeoutMs`, `showRosterOnStart`, `oneLineAsyncWidget`, and `forwardParentFlags`. Extension configuration layers the profile below project `.pi/settings.json` files across walked levels, nearest defined value wins; `control`, `parallel`, and `chain` replace whole objects. Setting `oneLineAsyncWidget: true` collapses the above-editor async widget to one summary line (expanding live on `Ctrl+O`), and all async widget layouts fit each rendered line to the container width without wrapping; see [`oneLineAsyncWidget`](configuration.md#onelineasyncwidget). Discovery's project merge stays project-only, preserving `agentScope: "project"`; `agentOverrides` replace the whole override per persona name, while `disableBuiltins` takes the nearest defined value. The separate `agentDirs` key contributes a per-level, project-only list instead of a nearest-wins value; a nearer `[]` or different list does not clear an ancestor's entries. Each list resolves against its defining settings directory, and the profile's list adds nothing. Override and create writes target the nearest project root. See the [settings source and precedence](configuration.md#settings-source-and-precedence) for execution-unit resolution, non-git behavior, and errors.

Use `agentScope: "user" | "project" | "both"` to control discovery; `both` is the default and project definitions win runtime-name collisions. Configured directories are project scope, so `user` excludes them.

In project `.pi/settings.json`, `agentDirs` accepts either form:

```json
{ "subagents": { "agentDirs": "../.claude/agents" } }
```

```json
{ "subagents": { "agentDirs": ["../.claude/agents", "../team-personas"] } }
```

Configured directories add to the defaults, leaving bundled and user-level discovery unchanged. An absent key or `[]` adds nothing. Relative entries resolve against that settings file's directory, independent of cwd; configured files use pi-cohort's existing frontmatter semantics. See [`agentDirs`](configuration.md#agentdirs) for validation, path handling, and loader errors.

Implementation (`src/agents/agents.ts`): `resolveUserAgentDirs()` / `preferredUserAgentDir()` order the user roots; `listFilesFlat` / `isAgentFileName` / `isChainFileName` do the flat read; `findGitRoot` (a `.git` file or directory, no subprocess) / `enumerateProjectLevels` / `dedupeByRealPath` / `readMergedProjectSubagentSettings` do the walk. `resolveNearestProjectAgentDirs` expands each level to `.agents`, `.pi/agents`, then that level's configured directories, before every nearer level's directories. `dedupeByRealPath` keeps only the last occurrence of each real directory on this expanded list, including symlinked defaults and repeated configured entries. `agentOverrides` merge is whole-object replacement per agent name across levels (disjoint fields do not compose). A builtin override's displayed `override.path` always points at the nearest project settings file even when the winning value came from a farther level - attribution is nearest-by-design.

Builtin agents load at the lowest priority, so a user or project agent with the same name overrides them. They do not pin a provider model; they inherit the parent session's current model and thinking level unless you set `subagents.agentOverrides.<name>.model` / `.thinking`. `oracle` is an advisory reviewer that critiques direction and proposes an execution prompt without editing files. `worker` is the implementation agent for normal tasks and approved oracle handoffs.

## Builtin overrides

You can override selected builtin fields without copying the whole agent. Overrides live in settings:

- User: `~/.pi/agent/settings.json`
- Project: `.pi/settings.json`

Example:

```json
{
  "subagents": {
    "agentOverrides": {
      "reviewer": {
        "inheritProjectContext": false
      }
    }
  }
}
```

Supported override fields are `model`, `fallbackModels`, `thinking`, `settings`, `systemPromptMode`, `inheritProjectContext`, `inheritSkills`, `defaultContext`, `disabled`, `skills`, `tools`, `toolsPrepend`, `toolsAppend`, and `systemPrompt`. Use `defaultContext: false` in builtin overrides to clear an inherited context default. Project overrides beat user overrides.

`toolsPrepend` and `toolsAppend` add tools around the agent's effective `tools` list without requiring you to restate the full list. The resolved order is `toolsPrepend + tools + toolsAppend`, with first-occurrence dedupe. They apply to both builtin and custom agents. For custom agents they compose around the frontmatter `tools` value whether or not it is set. Only the winning override scope (project beats user) is applied -- additive fields do not layer across scopes.

```json
"agentOverrides": { "scout": { "toolsPrepend": ["some_extension_tool"] } }
```

Any entry in the resolved list becomes a `--tools` allowlist on the child, and allowlists filter extension-registered tools too - an extension tool that loads in the child (registers, shows in discovery) is still hidden from the child's toolbelt unless its name is in the list. Exception: a step with `outputSchema` gets pi-cohort's `structured_output` tool added to its allowlist automatically; never add `structured_output` to `tools`/`toolsAppend` yourself, since the tool only exists on structured output steps.

Set `disabled: true` to hide a builtin from runtime discovery and agent-facing `subagent({ action: "list" })` output. For bulk control, set `subagents.disableBuiltins: true` in settings.

## Prompt assembly

Subagents are designed to be narrow by default. Custom agents start with a clean system prompt and only the context you intentionally give them. They do not automatically inherit Pi's whole base prompt, project instruction files, or discovered skills catalog.

Use these fields when an agent should see more:

| Field | Effect |
|---|---|
| `systemPromptMode: append` | Append the agent prompt to Pi's normal base prompt. |
| `inheritProjectContext: true` | Keep inherited project instructions from files like `AGENTS.md` and `CLAUDE.md`. |
| `inheritSkills: true` | Let the child see Pi's discovered skills catalog. |
| `defaultContext: fork` | Use forked session context when a launch omits `context`; explicit `context: "fresh"` still wins. |

Builtin agents opt into project instruction inheritance by default so they follow repo-specific rules out of the box. `delegate` also uses append mode because its job is orchestration inside the parent workflow.

## Agent frontmatter

A typical agent looks like this:

```yaml
---
name: scout
# Optional: registers this as code-analysis.scout while preserving name: scout
package: code-analysis
description: Fast codebase recon
tools: read, grep, find, ls, bash
extensions:
model: claude-haiku-4-5
fallbackModels: openai/gpt-5-mini, anthropic/claude-sonnet-4
thinking: high
settings: {"quietStartup": true}
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
skills: safe-bash, chrome-devtools
output: context.md
defaultReads: context.md
defaultProgress: true
completionGuard: false
interactive: true
maxSubagentDepth: 1
---

Your system prompt goes here.
```

Important fields:

| Field | Notes |
|---|---|
| `package` | Optional package identifier. A file with `name: scout` and `package: code-analysis` registers as `code-analysis.scout`; serialization keeps `name` and `package` separate. |
| `tools` | Builtin tool allowlist for this agent. |
| `extensions` | Omitted means normal extensions; empty means no extensions; comma-separated values allowlist specific extensions. |
| `model` | Default model. Bare ids prefer the current provider when possible, then unique registry matches. |
| `fallbackModels` | Ordered backup models for provider/model failures such as quota, auth, timeout, or unavailable model. Ordinary task failures do not trigger fallback. |
| `thinking` | Appended as a `:level` suffix at runtime unless a suffix is already present; unset means the parent session's level; `off` is emitted as `:off`. |
| `settings` | `settings.json` keys every child of this agent launches with in place of the parent's values, as JSON on one line. A per-call `settings` wins key by key. See [Child settings override](../skills/pi-cohort/reference/config-fields.md#child-settings-override-settings). |
| `systemPromptMode` | `replace` by default; `append` keeps Pi's base prompt. |
| `inheritProjectContext` | Set `false` to start the child with `--no-context-files`, excluding project instruction files. |
| `inheritSkills` | Set `false` to start the child with `--no-skills`, disabling Pi's discovered skills catalog. |
| `defaultContext` | Optional `fresh` or `fork` launch context default for this agent. |
| `skills` | Injects specific skills directly, regardless of `inheritSkills`. |
| `output` | Chain output default. Top-level single/parallel calls opt in with `output: true` or a path; Clarify edits also opt in for that invocation. |
| `defaultReads` | Files to read before running in chain/parallel behavior. Omitted top-level parallel-task `reads` still inherit this default. |
| `defaultProgress` | Chain progress default. Top-level parallel tasks opt in with `progress: true`; Clarify edits also opt in for that invocation. |
| `completionGuard` | Set `false` only for non-implementation agents that may mention implementation words while using mutation-capable tools such as `bash`. |
| `interactive` | Parsed for compatibility but not enforced in v1. |
| `maxSubagentDepth` | Tightens nested delegation for this agent's children. |

## Tool and extension selection

If `tools` is omitted, `pi-cohort` does not pass `--tools`, so the child gets Pi's normal builtin tools. If `tools` is present, regular tool names become an explicit allowlist. Path-like `tools` entries, such as extension paths or `.ts`/`.js` files, are treated as tool-extension paths rather than builtin tool names. Agents that declare only known read-only builtin tools skip the implementation completion guard, but `bash` and unknown tools stay mutation-capable. Use `completionGuard: false` for bash-enabled validators or advisors that should never be judged as implementation agents.

Examples:

- `tools` omitted and `extensions` omitted: normal builtins and normal extensions.
- `tools: read, bash`: only `read` and `bash` as builtins.
- `tools: subagent, read`: a child-safe `subagent` tool is available inside that child so it can run explicitly assigned nested fanout.

`extensions` controls child extension loading:

```yaml
# Omitted: all normal extensions load

# Empty: no extensions
extensions:

# Allowlist
extensions: /abs/path/to/ext-a.ts, /abs/path/to/ext-b.ts
```

When `extensions` is present, it takes precedence over extension paths implied by `tools` entries.

## Chain files

Chains are reusable workflows stored separately from agent files. Use `.chain.md` for simple sequential saved chains. Use `.chain.json` when a chain needs dynamic fanout.

| Scope | Path |
|---|---|
| User | `<PI_CODING_AGENT_DIR>/chains/*.chain.md`, `<PI_CODING_AGENT_DIR>/chains/*.chain.json` |
| Project * | `<level>/.pi/chains/*.chain.md`, `<level>/.pi/chains/*.chain.json` |

\* Aggregated across every level from cwd to the git root; nearest wins.

Chain roots are read **flat** (top-level `*.chain.md` / `*.chain.json` only), matching agent discovery in pi-cohort; nested subdirectories are not scanned. Project chains aggregate `<level>/.pi/chains` across the same git-root walk as agents, nearest level wins. If both `.chain.md` and `.chain.json` define the same parsed runtime chain name in the same scope, `.chain.json` wins. If user and project scopes define the same parsed runtime chain name, the project chain wins. Chains support the same optional `package` frontmatter as agents; `name: review-flow` plus `package: code-analysis` runs as `code-analysis.review-flow` (the package comes from frontmatter, not the directory).

Example:

```md
---
name: scout-planner
description: Gather context then plan implementation
---

## scout
phase: Context
label: Map auth flow
as: context
output: context.md

Analyze the codebase for {task}

## planner
phase: Planning
label: Implementation plan
reads: context.md
model: anthropic/claude-sonnet-4-5:high
progress: true

Create an implementation plan based on {outputs.context}
```

Each `.chain.md` `## agent-name` section is a step. Config lines such as `phase`, `label`, `as`, `outputSchema`, `output`, `outputMode`, `reads`, `model`, `skills`, and `progress` go immediately after the header. A blank line separates config from task text. In saved `.chain.md` files, `outputSchema` is a path to a JSON Schema file; direct tool calls and `.chain.json` files can pass the schema object inline.

With `outputSchema`, a normal prose-only completion without a `structured_output` call gets one in-process follow-up naming the schema and requesting no other text. The `structured_output` tool is `model-only`: the model calls it directly, never from a codemode script, where it is absent from `tools`. A valid call in that follow-up succeeds like a first-turn call, including for `stopOn` and `{outputs.name}`. A second missing call fails with `Missing structured_output call`; an invalid follow-up call fails validation without another follow-up.

A rejected scripted submission can recover after a later successful direct `structured_output` result: the codemode result must record an empty `details.calls` array and the first line of its last `Script error:` diagnostic must name `tools.structured_output`, with any error class or verb. A `Warning: truncated output` notice, missing or malformed call metadata, nested calls, or a first diagnostic line that lacks that token prevents this recovery. The shared foreground/background error detector skips only that rejection and earlier structured-output validation errors; unrelated read/bash errors and capture-write failures remain failures within its existing scan window. For a child that exits 0 without an explicit error or interruption and changes its `output` file during the attempt, the detector scans only messages after its last successful tool result, forgiving earlier tool errors and error-looking text in successful results while still failing on later errors within its existing scan window (with no successful tool result, the window is unchanged). Capture validation and process/completion guards still apply. A direct capture returns `terminate: true`, but capture alone does not guarantee termination of a multi-result batch or prevent queued follow-ups.

Attempted or invalid calls are not missing calls and do not trigger the missing-call follow-up. A model can correct an invalid call within the same turn, but validation failure does not cause a new follow-up turn. Cancellation, timeout, provider error, and exhausted limits do not get this recovery. When acceptance is also required, the child writes its acceptance report before calling `structured_output`. If the model adds prose despite the no-prose request, its last nonempty assistant text may replace the earlier report in `output:`.

For `output`, `reads`, `skills`, and `progress`, chain behavior is three-state: omitted inherits from the agent, a value overrides, and `false` disables. This chain inheritance is distinct from top-level execution: top-level single/parallel output is disabled until the call site or Clarify selects it, while top-level parallel progress is disabled until the call site or Clarify enables it; omitted top-level parallel-task `reads` still inherit `defaultReads`.

Use `phase` to group related work in status output, `label` for a readable step name, and `as` to store a successful step or parallel task result for later `{outputs.name}` references. Duplicate `as` names, invalid identifiers, and unknown output references fail before child execution.

Dynamic fanout is available only through direct `subagent({ chain: [...] })` JSON or saved `.chain.json` files. It expands an array from a prior structured named output, runs one child template per item, and stores the ordered collection under `collect.as`. The source must be structured output; prose is never parsed. `expand.maxItems` is required, over-limit arrays fail, nested fanout and arbitrary expressions are not supported, and `.chain.md` has no dynamic syntax in this release.

```json
{
  "name": "dynamic-review",
  "description": "Find review targets, fan out reviewers, then synthesize.",
  "chain": [
    {
      "agent": "scout",
      "task": "Return {\"items\":[{\"path\":\"...\",\"reason\":\"...\"}]} via structured_output.",
      "as": "targets",
      "outputSchema": { "type": "object" }
    },
    {
      "expand": {
        "from": { "output": "targets", "path": "/items" },
        "item": "target",
        "key": "/path",
        "maxItems": 12
      },
      "parallel": {
        "agent": "reviewer",
        "label": "Review {target.path}",
        "task": "Review {target.path}. Reason: {target.reason}",
        "outputSchema": { "type": "object" }
      },
      "collect": { "as": "reviews" },
      "concurrency": 4
    },
    {
      "agent": "worker",
      "task": "Synthesize fixes from {outputs.reviews}"
    }
  ]
}
```

Create simple `.chain.md` chains by writing files directly or with the `subagent({ action: "create", config: ... })` management action. Create dynamic `.chain.json` chains by writing the JSON file directly. Run saved chains with natural language or:

```text
/run-chain scout-planner -- refactor authentication
```

## Chain variables

Task templates support:

| Variable | Description |
|---|---|
| `{task}` | Original task from the first step. |
| `{previous}` | Output from the prior step, or aggregated output from a parallel step. |
| `{chain_dir}` | Path to the chain artifact directory. |
| `{outputs.name}` | Text value from a prior step or completed parallel task with `as: "name"` (compact JSON when the step had an `outputSchema`). |
| `{outputs.name.patchPath}` | Absolute path of the patch a `worktree: true` parallel task with `as: "name"` produced. Rejected pre-run when that step is not a worktree step; fails the chain at the referencing step when the task made no changes or the capture failed. |
| `{outputs.name.treePath}` | Absolute checkout root of a prior `worktree: true` parallel task with `as: "name"`, built lazily from its base commit plus captured patch. Rejected pre-run for a non-worktree producer; fails the referencing task before dispatch when no patch is available. |

See [Worktree isolation](orchestration-patterns.md#worktree-isolation) for lifecycle and acceptance constraints.

In `cwd`, only `{outputs.name.treePath}` output references are allowed; `{outputs.name}` and `{outputs.name.patchPath}` are rejected before execution. A step with `worktree: true` cannot contain any `cwd` output references. Effective child cwd precedence is task `cwd` > step `cwd` > run `cwd`. Dynamic fanout leaves use the same rule, but `{item}` substitution in `cwd` is unsupported.

Parallel outputs are aggregated with clear separators before being passed to the next step:

```text
=== Parallel Task 1 (worker) ===
...

=== Parallel Task 2 (worker) ===
...
```

## Stop conditions (`stopOn`)

Any chain step - sequential, parallel, or dynamic - may carry `stopOn: { path, in }`. `path` is an RFC 6901 JSON Pointer into the task's validated structured output (`""` is the root); `in` is a non-empty list of strings. After the step's tasks finish, each exit-0 task's structured output is checked: a resolved string equal to any member is a match. The step (every task of a parallel or dynamic step) must have an `outputSchema`; the chain is rejected before any child starts otherwise, with `Chain step N has stopOn but no outputSchema.` or `Chain step N task M has no outputSchema; stopOn requires one on every task.`

| Outcome | Result |
|---|---|
| match, no task failed | controlled stop: `isError: false`, header `Chain stopped at step N/M by condition /verdict in [FAIL]` (with a stop icon), no later step runs |
| match and a task failed (exit other than 0 or -1, collection-schema failure, group-acceptance failure) | the chain fails as today (`isError: true`), and the stop record plus every finished output is still attached |
| no match | the chain continues; a completed chain that carries `stopOn` anywhere still renders `## Outputs` |
| pointer missing or not a string | no match |
| `failFast`-skipped siblings | listed as skipped, never matched |

A condition match adds two sections to the result content. `## Stop` is one JSON object, identical in `details.stop` and in a background run's result file:

```json
{
  "reason": "condition",
  "stepIndex": 1,
  "condition": { "path": "/verdict", "in": ["FAIL"] },
  "matches": [
    { "stepIndex": 1, "taskIndex": 0, "as": "sr_1", "label": "task 3 review", "agent": "spec-reviewer", "value": "FAIL" }
  ]
}
```

`stepIndex` and `taskIndex` are 0-based; `taskIndex` is omitted for a sequential step. `## Outputs` lists every finished task of every executed step, grouped `### Step N` / `#### Task M (agent, as name)` with the task's final text and, when it had an `outputSchema`, its structured output as a fenced JSON block; headings are 1-based. Background runs deliver the same record through the completion notice (`Background task stopped: **chain:...**` followed by the `## Stop` block). A failed chain includes these sections only when the failing step had matches.

In `.chain.md` the value is the condition object as JSON on one line:

```md
## spec-reviewer
outputSchema: schemas/verdict.json
stopOn: {"path":"/verdict","in":["FAIL","BLOCKED"]}

Review {outputs.impl_1.patchPath}
```

`.chain.json` and management `config.steps[]` carry the object as-is. Not in scope: regex over text output, cancelling running siblings, or resuming a stopped chain at a later step - the parent issues a new chain for the remaining steps. Worktree patches are not integrated automatically: in an implementers -> spec reviewers -> code reviewer workflow, integration between spec review and code review is a parent action, followed by a new chain for the remaining steps.
