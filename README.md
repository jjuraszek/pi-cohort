<p align="center">
  <img src="https://raw.githubusercontent.com/jjuraszek/pi-cohort/main/pi-cohort.png" alt="pi-cohort" width="180">
</p>

# pi-cohort

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-donate-yellow?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/jjurasszek)

Coordination for the [pi coding agent](https://github.com/earendil-works/pi): one parent agent delegates to focused child agents.

## The problem

A single agent reviewing its own work is theater - it shares the blind spots that produced the bug in the first place. And one agent can't hold a large task, a plan, and three parallel audits in one context without drift: the further into a task it gets, the more the earlier decisions blur.

`pi-cohort` gives the parent agent a `subagent()` tool to delegate to focused child agents, each with its own fresh context and one job. The parent stays in control and brings results back - a team with one orchestrator, not a swarm.

## Why this is different

- **Fresh eyes, not the same model talking to itself.** A reviewer child has no stake in the code it's checking and no memory of writing it.
- **The parent stays in control.** Children don't spawn their own children unless explicitly allowed (`tools: subagent`), and nesting is depth-capped - no runaway fanout.
- **Delegation is a tool call, not a mode switch.** You keep talking to Pi normally; it decides when a task benefits from a second set of eyes, a parallel scout, or a background run.

## Part of the pi agent toolkit

Four independent extensions for the [pi coding agent](https://github.com/earendil-works/pi), each owning one concern of running agents seriously:

- [pi-quiver](https://github.com/jjuraszek/pi-quiver) - capabilities (fetch, doc conversion, session tools)
- **pi-cohort - coordination (delegate to focused child agents)**
- [pi-condense](https://github.com/jjuraszek/pi-condense) - context economy (prune context, keep it recoverable)
- [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) - process (the gated brainstorm->ship workflow)

[pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) has a hard runtime dependency on this package - its personas dispatch through `subagent()`. The rest are complementary, not required.

## Installation

Requires Pi >=1.5.0. For a Node-free install with upstream compiled Pi, first set `settings.npmCommand` to a package manager that runs without Node, such as `["bun"]`. Upstream Pi defaults to `npm`.

```bash
pi install npm:pi-cohort
```

### Supported runtimes

Children and detached coordinators use the original parent's runtime, even when you resume a run from another Pi installation:

- **Standalone Pi compiled with Bun >=1.4.3** (verified on Pi-Bolt): children run the parent executable directly. No Node installation is required. Background runs and external execution backends require the executable's `BUN_BE_BUN=1` interpreter mode. `pi-cohort` sets it only for helper scripts. Bun's virtual entry path alone cannot prove that a manifest-less binary is Pi.
- **Node >=20**: CLI sessions pin the parent's Node executable and Pi entry path. SDK sessions such as Pi Web use the parent's Node executable and the Pi installation that loaded the extension. `pi-cohort` accepts the package directory Pi reports only if it belongs to `@earendil-works/pi-coding-agent` and its declared `bin.pi` resolves inside that package.

These paths are not a version lock: replacing Node or Pi in place changes what runs. If a recorded file disappears, launch fails without falling back to `PATH` or the current parent's installation. Restore the original paths or start a new run. You can inspect legacy records without a runtime identity but cannot resume them.

## Execution backend extension API

External execution backends are currently unsupported on Windows, for both foreground and background runs. Native execution remains supported.

`pi-cohort/execution-backend` is the public API for Pi extensions that add child execution surfaces. Pi's TypeScript-aware runtime loads the API; bare Node is not a supported execution path. Consumers outside Pi must supply a TypeScript-aware loader such as [jiti](https://github.com/unjs/jiti).

An adapter registers its backend in extension load order. To make that backend available to background runs, registration also supplies an optional reload descriptor:

```ts
import {
  EXECUTION_BACKEND_PROTOCOL_VERSION,
  registerExecutionBackend,
  type ExecutionBackendFactory,
} from "pi-cohort/execution-backend";
import { createBackend } from "./adapter.ts";

export const createExampleBackend: ExecutionBackendFactory = createBackend;

// src/execution-backend.ts, exported as "./execution-backend".
// Pi invokes the default extension; the coordinator invokes only the factory.
export default async function () {
  registerExecutionBackend(await createExampleBackend(), {
    reload: {
      protocolVersion: EXECUTION_BACKEND_PROTOCOL_VERSION,
      packageJsonUrl: new URL("../package.json", import.meta.url).href,
      publicSubpath: "./execution-backend",
      factoryExport: "createExampleBackend",
    },
  });
}
```

The descriptor has exactly four fields. `packageJsonUrl` must be an absolute `file:` URL for the adapter package's real `package.json`. `publicSubpath` must be `"."` or an explicit non-pattern `"./..."` entry in that package's `exports`. `factoryExport` names a public, zero-argument export from that subpath; it may return the backend or a promise of it. The reconstructed backend must have the same `name` and protocol version as the original registration.

Cohort serializes only backend names and validated reload descriptors into its detached coordinator - never live backend objects or an environment capsule. The coordinator reloads registrations in their original order before selecting a backend, and every child launch receives its exact resolved `cwd`. Selecting `native` bypasses reload entirely. An explicit backend selection reports that backend's reload failure; `auto` reports any registered reload failure rather than silently changing policy. Once reload succeeds, normal auto-detection still falls back to native when no registered backend is available. Backends registered without `reload` remain usable in the foreground but cannot be reconstructed for a background run.

A backend whose surface sets its own identity variables declares them with `surfaceEnvironmentPrefixes` (for example `["CMUX_"]`). Each child attempt then drops the parent's keys with those prefixes and takes the launched surface's values instead, so mux-aware tools in the child address the child's surface. Prefixes must be nonblank strings.

Each launch pi-cohort makes carries `request.awareness`; the field is optional in the type and the conformance testkit launches without it, so read `request.awareness?.options`. `title` is the child's display name. `options` is present only when the user set launch options for this backend: it is the object at `subagents.executionBackendOptions.<backend name>` in that child's [`settings` override](skills/pi-cohort/reference/config-fields.md#child-settings-override-settings), the agent's merged with the call's. A backend reads its launch options from it, such as where to open the child, and defines the keys.

- pi-cohort takes `executionBackendOptions` out of the override before it writes the child's `settings.json`. Options alone do not put a child on its own agent directory, and they change no other field of the request.
- Without options for this backend, `awareness` is `{ title }`.
- pi-cohort checks only that the options are an object and ignores a value of any other type, so the backend receives no `options` for it. A `launch` that throws on a value fails that child with `External execution startup failed`, which never carries the backend's message.
- Options apply when the child is launched: `reattach` receives the stored handle, not a request.

A user sets a default for every launch of an agent in its frontmatter (or `subagents.agentOverrides.<name>.settings`), here for a backend named `example`:

```yaml
---
name: reviewer
settings: {"subagents": {"executionBackendOptions": {"example": {"placement": "split"}}}}
---
```

and overrides it for one call or one task:

```ts
subagent({ tasks: [
  { agent: "reviewer", task: "Review the diff", settings: { subagents: { executionBackendOptions: { example: { placement: "tab" } } } } },
  { agent: "reviewer", task: "Review the tests" },
] })
```

The first child's launch receives `request.awareness.options` as `{ placement: "tab" }`, the second as `{ placement: "split" }`.

## Mental model

Pi is the parent session. A subagent is a focused child Pi session with its own job. When you ask for a subagent, Pi starts the child, gives it the task, and brings the result back. Foreground runs stream in the conversation; background runs keep working and can be checked later.

Installing the extension does not start an automatic reviewer in the background - it gives Pi a delegation tool. If you want every implementation reviewed, say so in your prompt or project instructions:

```text
When you finish implementing, run a reviewer subagent before summarizing.
```

```mermaid
flowchart TB
    P[parent session<br/>stays in control] -->|"subagent()"| D{dispatch}
    D -->|single| C1[child: fresh context, one job]
    D -->|parallel| C2[child A]
    D -->|parallel| C3[child B]
    D -->|chain| C4[child 1] --> C5[child 2]
    C1 --> R[results]
    C2 --> R
    C3 --> R
    C5 --> R
    R --> P
```

## Quick example

You do not need to create agents, write config, or learn slash commands. After installing, ask Pi for delegation in plain language:

```text
Use reviewer to review this diff.
```

```text
Ask oracle for a second opinion on my current plan.
```

```text
Run parallel reviewers: one for correctness, one for tests, and one for unnecessary complexity.
```

Run implementers and spec reviewers in the first call, stopping the chain on `FAIL`:

```ts
subagent({ async: false, chain: [
  { parallel: [
      { agent: "implementer", as: "impl_1", task: "Implement task 1", outputSchema: statusSchema },
      { agent: "implementer", as: "impl_2", task: "Implement task 2", outputSchema: statusSchema },
    ], worktree: true, stopOn: { path: "/status", in: ["NEEDS_CONTEXT", "BLOCKED"] } },
  { parallel: [
      { agent: "spec-reviewer", as: "sr_1", cwd: "{outputs.impl_1.treePath}", acceptance: { level: "attested" }, task: "Review {outputs.impl_1.patchPath}", outputSchema: verdictSchema },
      { agent: "spec-reviewer", as: "sr_2", cwd: "{outputs.impl_2.treePath}", acceptance: { level: "attested" }, task: "Review {outputs.impl_2.patchPath}", outputSchema: verdictSchema },
    ], stopOn: { path: "/verdict", in: ["FAIL"] } },
]})
```

The parent applies the accepted patches, runs its tests, and issues a second call for code review over the integrated diff:

```ts
subagent({ async: false, agent: "code-reviewer", task: "Review the integrated diff" })
```

A match ends the chain after that step as a controlled stop (not an error): the result carries a `## Stop` JSON record naming every matching task and a `## Outputs` section with every finished task's output. A chain without `stopOn` behaves exactly as before.

In a saved `.chain.md` the condition is one line per step, the object as JSON:

```md
stopOn: {"path":"/verdict","in":["FAIL"]}
```

That's the whole surface for day-to-day use. More phrasing patterns: [doc/commands.md](doc/commands.md#prompt-cookbook-appendix).

Review and delivery workflows live in pi-gauntlet; pi-cohort ships delegation primitives plus `/skill:investigate <request>` and `/skill:handoff [--out <path> | --key <stem>]` (the brief lands in `<tmpdir>/pi-handoff/<primary>--<leaf>.md` by default; contract in [doc/handoff-template.md](doc/handoff-template.md)).

## Architecture

`subagent` is a direct-call tool (`exposure: "model-only"`), not reachable from codemode scripts or `ctx.executeTool`, and stays declared in codemode `only` mode.

`subagent()` supports four dispatch shapes, all through the same tool:

| Mode | Use it for |
|---|---|
| Single | One focused child: review a diff, scout a codebase, plan a change. |
| Parallel | N children at once, e.g. three reviewers with different angles. |
| Chain | Sequential steps where each agent's output feeds the next (`scout -> planner -> worker -> reviewer`). |
| Async | Any of the above, backgrounded, so the parent keeps working or ends its turn cleanly. |

`context: "fork"` starts a child from a real branched session instead of a fresh one, when it needs the parent's history. Cost across the whole subtree - main loop plus every foreground/background/nested child - rolls up into one `Σ$` total in the footer; see [doc/observability.md](doc/observability.md).

Each child session is named `<agent> <child stop id> from <parent>`. The stop id is exactly the first six characters of the child's UUID, stable across retries and independent of its position:

| Child | Session name |
|---|---|
| Single `scout` from a session named `billing reports` | `scout 3f9a1c from billing reports` |
| Third task (index 2) of a parallel run | `scout 7b20de from billing reports` |
| `scout` from an unnamed session | `scout 3f9a1c from <parent session id>` |

Every child or run row starts with its own six-character stop id, including pending and settled rows. A nested child names its immediate parent: `worker 7b20de from scout 3f9a1c from billing reports`. Run ids still address `status` and `resume`; `resume` keeps its zero-based child `index` and the `Revive child` hint.

`subagent({ action: "interrupt", id: "3f9a1c" })` stops that child and its subtree, not its siblings. A run id stops the whole run and its subtree. In the foreground, a child-id stop returns sibling outputs with the stopped child marked `INTERRUPTED`; a chain parallel or dynamic step fails without running later steps, retaining sibling outputs and static worktree patches. In the background, siblings finish and retain their statuses and outputs; the stopped child and overall run settle as `paused`, with the existing pause summary plus any descendant-stop diagnostic, also shown by `status`. See the [foreground result contract](doc/programmatic-api.md#foreground-stop-by-id) and [background transport](doc/programmatic-api.md#background-stop-by-id).

While the calling agent waits, type `/child-check` to see what this session's running native foreground and background children are doing. Type `/child-check 3f9a1c` for one child, or `/child-check 3f9a1c Is it still testing?` to ask about its activity. The saved transcript card shows the observations separately from the session model's assessment or answer. The check neither messages nor stops a child, and the calling agent never receives the card.

To stop a child instead, type `/child-interrupt 3f9a1c` using the id at the start of its row. The command also accepts nested child ids and whole run ids. If the six-character prefix is ambiguous, use tab completion or type a longer prefix from the notice. See [command syntax and completion rules](doc/commands.md#direct-commands).

Every child process also gets these environment variables, stable inputs for other extensions (for example, a session roster linking each child to its parent):

| Variable | Value | Set |
|---|---|---|
| `PI_SUBAGENT_CHILD` | `1` | on every child |
| `PI_SUBAGENT_CHILD_AGENT` | the child's agent name | when the agent is known |
| `PI_SUBAGENT_RUN_ID` | the full run id, distinct from the child's stop id | when the run id is known |
| `PI_SUBAGENT_OWNER_PID` | the spawning process's pid for the native owner watch; empty disables the watch for external attempts, whose host watches the owner socket | on every child |
| `PI_SUBAGENT_PARENT_SESSION_ID` | the pi session id of the session that launched the child | on every child; a nested child gets its immediate parent's id, never an inherited ancestor's |
| `PI_SUBAGENT_BASE_AGENT_DIR` | the parent's agent directory | non-empty only on a child launched with a [`settings` override](skills/pi-cohort/reference/config-fields.md#child-settings-override-settings), whose `PI_CODING_AGENT_DIR` is a temporary directory holding the merged `settings.json` |

Full reference: agent/chain authoring in [doc/agents-and-chains.md](doc/agents-and-chains.md), exact command syntax in [doc/commands.md](doc/commands.md), the raw tool API in [doc/programmatic-api.md](doc/programmatic-api.md).

## Key concepts

| Term | Meaning |
|---|---|
| Subagent | A focused child Pi session with one job and (by default) a fresh context. |
| Agent (persona) | A markdown file with frontmatter defining a specialist: `scout`, `planner`, `worker`, `reviewer`, `context-builder`, `oracle`, `delegate`, `monitor`. Full table: [doc/agents-and-chains.md](doc/agents-and-chains.md#builtin-agents-in-plain-english). |
| Chain | A saved or inline sequence of agent steps, with fan-out/fan-in support and an optional per-step `stopOn` condition that ends the chain when a child's structured output matches (for example a reviewer's `FAIL` verdict). Field reference: [doc/agents-and-chains.md](doc/agents-and-chains.md#stop-conditions-stopon). |
| Fresh vs. forked context | Fresh = clean slate; forked = a real branch of the parent's session history. |
| Recursion guard | Depth cap on nested delegation so a child can only fan out if explicitly allowed. |
| `Σ$` / `cost:external` | The session-wide cost rollup, and the protocol other extensions use to report into it. |

## When to use / when NOT to use

**Use it for:** code review with a second set of eyes, parallel audits (correctness/tests/complexity as separate passes), scoping/planning before a bigger change, background work that shouldn't block the main conversation.

**Don't use it for:** a trivial single-shot edit - the delegation overhead isn't worth it. It's also not an always-on background reviewer; nothing runs automatically unless you or your project instructions ask for it.

## Configuration

Most installs need zero configuration. Set options under `subagents` in the profile's `settings.json` or project `.pi/settings.json`; project levels override the profile, nearest wins. See the [settings reference and migration guide](doc/configuration.md) for defaults, whole-object replacement, and moving legacy configuration.

Run history lives under the pinned profile's `pi-cohort/` root and has no automatic age expiry. Status listings can grow without bound as history accumulates. To remove history manually, delete only a terminal top-level run directory after confirming its entire subtree has stopped; never delete queued or running state, individual nested records, or shared route files. This removes that directory's status and resume lookup, not separately stored session files or shared routes. Keep those sessions if you need their context; deleting a run directory is not a complete session purge. Storage details: [doc/observability.md](doc/observability.md#files-logs-and-observability).

A queued start that never publishes running status stays unresolved: pi-cohort does not automatically recover or revive it. Start a new run instead.

Parent extension CLI flags (e.g. pi-lens's `--no-autofix`) are forwarded into spawned children by default, so subagents inherit the same tooling behavior you launched with; toggle with [`forwardParentFlags`](doc/configuration.md#forwardparentflags).

Optional companions:

- [pi-essentials](https://github.com/jjuraszek/pi-essentials) - lets `context-builder` read referenced URLs. [doc/skills-and-companions.md](doc/skills-and-companions.md#optional-pi-essentials-companion)

## Deeper reference

- [doc/agents-and-chains.md](doc/agents-and-chains.md) - builtin agents, frontmatter, overrides, chain files and variables
- [doc/commands.md](doc/commands.md) - exact slash-command syntax, prompt cookbook
- [doc/programmatic-api.md](doc/programmatic-api.md) - the raw `subagent()` tool parameters
- [doc/configuration.md](doc/configuration.md) - all settings keys
- [doc/observability.md](doc/observability.md) - where runs show up, cost tracking, events
- [doc/skills-and-companions.md](doc/skills-and-companions.md) - skills injection, bundled skill, optional companions
- [doc/orchestration-patterns.md](doc/orchestration-patterns.md) - recommended loop, acceptance gates, worktree isolation, recursion guard

## Relationship to the other repos

`pi-gauntlet`'s gated workflow runs its planner/implementer/reviewer personas through this package's `subagent()` - without pi-cohort, gauntlet has no dispatch mechanism. `pi-condense` reports its own summarization spend through the `cost:external` protocol this package aggregates into `Σ$` (see [doc/observability.md](doc/observability.md)). `pi-quiver` has no code coupling here.

## Roadmap

See [CHANGELOG.md](CHANGELOG.md) for shipped work in progress.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) - issues follow a Context / Problem / Idea / Acceptance Criteria template; PRs run the [pi-gauntlet](https://github.com/jjuraszek/pi-gauntlet) workflow (one-liners exempt from ceremony, never from keeping docs truthful).

## Support

If `pi-cohort` is useful, consider [buying me a coffee](https://buymeacoffee.com/jjurasszek).
