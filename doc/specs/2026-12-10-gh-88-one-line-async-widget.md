# Opt-in one-line async widget and render-width line fitting

**Ticket:** #88
**Goal:** Add `settings.json#subagents.oneLineAsyncWidget` (default `false`) for a single-line collapsed async widget summary and fit every rendered async widget line to `render(width)` without wrapping across all layouts.
**Amend-grant:** every later spec amendment in this flow (corrected facts, paths, verification lines, and scope, acceptance-criteria, or public-contract edits alike) applies without asking; only a redraw (changed problem statement, component added, removed, or re-bounded) still stops for you, and the grant never stands in for a spec approval.
**Engine:** loop
**Predecessor:** none

## Problem

When background subagents run in `pi-cohort`, the above-editor async widget (`WIDGET_KEY = "pi-cohort-async"`) renders multiple lines per run. Two issues affect operators using split panes or parallel background runs:

1. **Unfitted wrapping across every layout:** `buildWidgetComponent` in `src/tui/render.ts` sizes rows once from `getTermWidth()` (`process.stdout.columns || 120`) and wraps each budgeted row inside `new Text(line, 1, 0)`. In `@earendil-works/pi-tui`, `Text.render(width)` reserves 2 horizontal padding cells whenever `width >= 3` and word-wraps overflowing text via `wrapTextWithAnsi`. Any line rendered inside a container narrower than `process.stdout.columns` (or reaching `columns - 1` or `columns`) wraps into extra physical rows.
2. **Stale expansion state and missing opt-in one-line mode:** `renderWidget` snapshots `ctx.ui.getToolsExpanded?.() ?? false` once when registering the widget. When the user presses `Ctrl+O`, Pi flips its expansion flag and redraws, but `setToolsExpanded` does not call `setExpanded` on extension widgets, leaving the mounted widget on the old layout until the tracker publishes a new snapshot. Users who prefer minimal above-editor height also have no opt-in way to collapse background runs to a single summary line.

### Verified claims and implicit dependencies

- **Held - widget registration and wrapping root cause:** Checked `src/tui/render.ts:32-34, 872-880, 920-927` and `node_modules/@earendil-works/pi-tui/dist/components/text.js:58-70`. `buildWidgetComponent` creates a `Container` of `Text(line, 1, 0)` children built once at `getTermWidth()`; `Text.render(width)` deducts `paddingX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)))` per side and wraps overflow. Reproduced with a synthetic single running job at `process.stdout.columns = 140`: `render(48)` produced 8 wrapped rows instead of 6 logical rows.
- **Held - idiomatic Pi TUI component pattern:** Checked `@earendil-works/pi-coding-agent` (`types.d.ts`, `docs/extensions.md`, `interactive-mode.js`) and `@earendil-works/pi-tui` (`index.d.ts`, `docs/tui.md`, `truncated-text.js`) across installed Pi 1.9.0 and local test dependency Pi 1.5.0. `setWidget(key, (tui, theme) => Component)` is the canonical extension widget API (string arrays wrap through `Text(line, 1, 0)` and cap at `MAX_WIDGET_LINES = 10`; `setStatus` is footer-only; `TruncatedText` truncates static text from the right with `\x1b[0m` reset, dropping trailing hints and causing background bleed). Returning an inline `{ render(width), invalidate() }` component follows `SubagentControlNoticeComponent` (`src/extension/index.ts:189-212`) and `ChildCheckCard` (`src/tui/child-check-card.ts:53-93`).
- **Held - render-time `getToolsExpanded()` required for `Ctrl+O`:** Checked `interactive-mode.js` in Pi 1.9.0 and Pi 1.5.0. `setToolsExpanded` updates `toolOutputExpanded` and triggers a redraw via `showStatus`, without invoking `setExpanded` on extension widget containers. Reading `ctx.ui.getToolsExpanded?.() ?? false` inside `render(width)` switches layouts immediately on redraw.
- **Held - settings ladder and validation:** Checked `src/agents/agents.ts:137-153, 519-530, 598-612`, `src/shared/types.ts:930-955`, and `src/extension/index.ts:554`. Adding `oneLineAsyncWidget?: boolean` to `ExtensionConfig` and `oneLineAsyncWidget: "boolean"` to `EXTENSION_SETTING_TYPES` inherits nearest-wins resolution (`<PI_CODING_AGENT_DIR>/settings.json`, default `~/.pi/agent/settings.json`, < walked project `.pi/settings.json`) and warn-and-drop type validation that keeps sibling keys intact.
- **Held - docs surfaces:** Checked `doc/configuration.md`, `doc/agents-and-chains.md:91` (lists 16 layered keys, becomes 17), `doc/observability.md`, `README.md`, and `CHANGELOG.md` (currently has no `## [Unreleased]` heading).
- **Not checked - live Pi 1.8.0 session with reporter's runs:** Checked locally installed Pi 1.9.0 and Pi 1.5.0 runtimes; Pi 1.8.0 and the reporter's run data are not present locally, so verification relies on those local runtimes and synthetic widget/settings fixtures.
- **Implicit dependencies traced:** `src/tui/render.ts` (`renderWidget`, `buildWidgetComponent`, `buildWidgetLines`, `truncLine`, `compactSingleWidgetLines`, `fitWidgetLineBudget`, `widgetStepGlyph`, `widgetJobsRunningSeed`, `buildAsyncChainStepSpans`, `widgetJobName`), `src/tui/render-helpers.ts` (`nestedRunName`), `src/runs/shared/nested-events.ts` (`hasLiveNestedDescendants`), `src/runs/background/async-job-tracker.ts` (`rerenderWidget`, poller, `retainedRoots`), `src/extension/index.ts` (`session_start`, `tool_result`, `resetSessionState`), `src/agents/agents.ts` (`EXTENSION_SETTING_TYPES`, `readSubagentSettings`, `resolveExtensionConfig`), `test/integration/render-widget.test.ts`, `test/unit/settings-session-start.test.ts`, and `test/unit/execution-backend-project-settings.test.ts`.
- **Related specs (context only):** Builds on `doc/specs/2026-10-26-gh-29-settings-ladder.md` (nearest-wins `settings.json#subagents` ladder) and `doc/specs/2026-11-11-gh-62-universal-child-stop-handle.md` (expanded widget keeps all live stop handles discoverable; its `/interrupt-child` name was superseded by `doc/specs/2026-12-02-gh-83-child-check-command.md`).

Framing: kept

## Acceptance criteria

Ticket #88, Acceptance Criteria, rows verbatim:

- [ ] `settings.json#subagents.oneLineAsyncWidget` is supported as an optional boolean (default `false`), follows the existing nearest-wins settings ladder (`~/.pi/agent/settings.json` < project `.pi/settings.json`), and warns and drops non-boolean values without discarding sibling keys.
  in-scope
- [ ] With `oneLineAsyncWidget` unset or `false`, the collapsed and expanded async widget layouts stay unchanged in content.
  in-scope
- [ ] With `oneLineAsyncWidget: true` and tool output collapsed, `render(width)` returns exactly one line across single, parallel, chain, and multi-run background jobs showing running and done counts, running agent labels as far as they fit, and the `Ctrl+O` hint, with `visibleWidth(line) <= width` and an ellipsis when truncated.
  in-scope
- [ ] With `oneLineAsyncWidget: true` and tool output expanded (`Ctrl+O`), the widget renders the full expanded layout.
  in-scope
- [ ] For both default and one-line layouts, collapsed and expanded, rendering the widget component at a width narrower than `process.stdout.columns` (for example `width = 48` when `columns = 140`) produces no wrapped lines and every rendered line has `visibleWidth(line) <= width`, updating when `render(width)` is called with a different width.
  in-scope
- [ ] `doc/configuration.md`, `doc/agents-and-chains.md`, and `CHANGELOG.md` document `oneLineAsyncWidget` and the width-fitting behavior.
  in-scope

## Legs

### Leg: jjuraszek/pi-cohort
branch: feat/one-line-async-widget
contract:
- create: git worktree add <home> -b <branch>
- home: .worktrees/<name>
- spec-dir: doc/specs
- plan-dir: doc/plans
- verification: env -u PI_CODING_AGENT_DIR npm run test:unit && npm run test:integration && npm run test:all
Rules: AGENTS.md
Rules: doc/observability.md
Rules: doc/agents-and-chains.md
Rules: .agents/skills/release/SKILL.md
Rules: README.md
Rules: CHANGELOG.md
Rules: doc/handoff-template.md
Rules: .pi/gauntlet.md
Rules: AGENTS.core.md
Rules: scripts/check-agents-core.mjs
scope: AC 1, AC 2, AC 3, AC 4, AC 5, AC 6
design: src/shared/types.ts, src/agents/agents.ts, src/extension/index.ts, src/runs/background/async-job-tracker.ts, src/tui/render.ts, test/unit/execution-backend-project-settings.test.ts, test/unit/settings-session-start.test.ts, test/integration/render-widget.test.ts, doc/configuration.md, doc/agents-and-chains.md, CHANGELOG.md

## Design

### 1. Settings resolution and state plumbing

- Add `oneLineAsyncWidget?: boolean` to `ExtensionConfig` and `oneLineAsyncWidget?: boolean` to `SubagentState` in `src/shared/types.ts`.
- Add `oneLineAsyncWidget: "boolean"` to `EXTENSION_SETTING_TYPES` in `src/agents/agents.ts`.
- `resolveExtensionConfig(cwd)` resolves `oneLineAsyncWidget` through the existing nearest-wins ladder (`<PI_CODING_AGENT_DIR>/settings.json`, which defaults to `~/.pi/agent/settings.json`, overridden by project `.pi/settings.json` walked from git root to `cwd`). Preserve the existing sparse-config merge contract: absent keys stay absent in `readSubagentSettings` and `resolveExtensionConfig` (never defaulted at a layer or resolver seam so a nearer file omitting the key cannot mask a lower `true`). Non-boolean values emit `readSubagentSettings`'s warning naming the file and key, drop only `oneLineAsyncWidget`, and preserve sibling keys and any lower-precedence valid boolean.
- In `src/extension/index.ts` inside `session_start`, reuse the existing `resolveExtensionConfig(ctx.cwd)` call (matching `showRosterOnStart`'s once-per-session lifecycle) and apply the effective `false` default after merging via `state.oneLineAsyncWidget = config.oneLineAsyncWidget === true`. `resetSessionState` clears active jobs without resetting `state.oneLineAsyncWidget`. Extend the `settings.json#subagents` example in the `src/extension/index.ts` file header comment to include `oneLineAsyncWidget`.
- In `src/runs/background/async-job-tracker.ts`, `rerenderWidget` passes `{ oneLine: state.oneLineAsyncWidget }` as the fourth argument to `renderWidget(ctx, jobs, roots, { oneLine: state.oneLineAsyncWidget })`.

### 2. Width-aware widget component

- Update `renderWidget` in `src/tui/render.ts` to accept `options?: { oneLine?: boolean }`. When `jobs.length === 0 && retainedRoots.length === 0`, keep calling `ctx.ui.setWidget(WIDGET_KEY, undefined)`. Otherwise capture `const ui = ctx.ui` once at registration and call `ui.setWidget(WIDGET_KEY, buildWidgetComponent(jobs, () => ui.getToolsExpanded?.() ?? false, retainedRoots, options?.oneLine === true))` so each render calls `ui.getToolsExpanded()` directly without re-entering `ctx.ui`'s runner-active getter on every frame.
- Update `buildWidgetComponent` in `src/tui/render.ts` to accept `isExpanded: () => boolean` and `oneLine = false`, and return a factory `(_tui, theme) => Component` whose component implements `render(width: number): string[]` and `invalidate(): void` directly (no `Container` and no `new Text(line, 1, 0)`).
- Cache `{ width, expanded, lines }` on the component instance. On `render(width)`:
  1. Read `expanded = isExpanded()`.
  2. Return `cached.lines` if `cached` exists and `cached.width === width && cached.expanded === expanded`.
  3. Compute `paddingX = width >= 3 ? 1 : 0` and `innerWidth = Math.max(1, width - paddingX * 2)`.
  4. When `oneLine && !expanded`, produce `[fitWidgetLine(buildOneLineWidgetRow(jobs, retainedRoots, theme, innerWidth), width, paddingX)]`.
  5. Otherwise (default collapsed, default expanded, or one-line expanded), build rows with the existing `compactSingleWidgetLines` / `buildWidgetRows` + `retainedWidgetRows` + `fitWidgetLineBudget` pipeline at `innerWidth`, and map every emitted row through `fitWidgetLine(line, width, paddingX)`.
  6. Store and return the resulting `string[]`.
- `invalidate()` clears the cached render tuple so the next `render(width)` recomputes.
- Leave exported `buildWidgetLines(jobs, theme, width, expanded, retainedRoots)` unchanged as a semantic test helper.

### 3. Leaf aggregation and one-line summary layout

- Add a raw status classifier helper in `src/tui/render.ts` shared across `AsyncJobStep["status"]`, `AsyncJobState["status"]`, and nested run/step statuses before any styling (never calling `widgetStepStatus`, which formats themed text):
  - `"running"` -> `running`
  - `"pending" | "queued"` -> `queued`
  - `"complete" | "completed"` -> `done`
  - `"failed"` -> `failed`
  - `"paused" | "interrupted"` -> `paused` (matching nested projection, which encodes paused steps as `"interrupted"`)
- Add `summarizeAsyncWidget(jobs, retainedRoots)` in `src/tui/render.ts`. It iterates all `jobs` (never capped by `MAX_WIDGET_JOBS`), ordered by the existing widget priority (`running` first, then `queued`, then other states, preserving input order within ties), followed by all `retainedRoots`, using one consistent leaf traversal rule across running and terminal jobs:
  - **Shared identity-based leaf rule:** Maintain a seen-identity set across job trees and `retainedRoots` keyed by stable nested run/step identity (never by display label) so any child appearing in both `step.children` and `job.nestedChildren` (or aliased in `retainedRoots`) is counted once, while distinct workers sharing the same name both count and both emit running labels in order without deduplication. Count an owning step or run as a unit only when it has no nested descendants; whenever it has descendants, descend to its leaves instead of counting both parent and descendants. Walk both attached (`step.children`) and unattached (`job.nestedChildren` / `node.children`) children across all job states. Count settled leaves (`done`, `failed`, `paused`) in displayed job trees and `retainedRoots` toward those totals; treat "live" (`pending | running`, as in `hasLiveNestedDescendants`) solely as the retention criterion, not as a second counting pass.
  - **Job with `job.steps && job.steps.length > 0`:** For each stored step, if it has attached `step.children`, descend into those children under the shared leaf rule; otherwise classify raw `step.status` (pushing `step.label ? "${step.agent} - ${step.label}" : step.agent` when `running`). For active chains (`job.status === "running" || job.status === "queued"`) with `job.chainStepCount`, inspect `buildAsyncChainStepSpans(job.chainStepCount, job.steps.length, job.parallelGroups)` and add 1 to `queued` for each planned span without a stored step row (counting stored `"pending"` rows once and never using `stepsTotal` subtraction). Then walk any unattached `job.nestedChildren` through the shared identity-based leaf rule.
  - **All step-less jobs:** If `job.nestedChildren?.length`, walk `job.nestedChildren` under the shared identity-based leaf rule; otherwise fall back to 1 unit classified by raw `job.status` (pushing `widgetJobName(job)` when `running`).
  - **`retainedRoots` (and nested trees walked above):** For each `NestedRunSummary` node, descend into `node.steps` (recursing into `step.children` when present, else counting the step leaf with `step.label ? "${step.agent} - ${step.label}" : step.agent`) and also walk any unattached `node.children`; if a node has neither steps nor children, count the node itself as 1 leaf using raw `node.status` and label `nestedRunName(node)` (`src/tui/render-helpers.ts`) when `running`.
- Add `buildOneLineWidgetRow(jobs, retainedRoots, theme, innerWidth)` in `src/tui/render.ts`:
  - Select overall status priority: `running > 0 ? "running" : paused > 0 ? "paused" : queued > 0 ? "queued" : failed > 0 ? "failed" : "complete"`. Render its glyph via `widgetStepGlyph(glyphStatus, theme, seed)` where `glyphStatus` maps `"queued"` to `"pending"` (matching `AsyncJobStep["status"]`) and `seed` is `jobs.length > 0 ? widgetJobsRunningSeed(jobs) : undefined` (so `retainedRoots`-only summaries use `undefined` for the static glyph).
  - Build `counts = "${running} running · ${done} done"`, appending ` · ${queued} queued`, ` · ${failed} failed`, and ` · ${paused} paused` only when each count is greater than 0. Set `fullPrefix = "${glyph} Async: ${counts}"`, `compactPrefix = counts`, and `hint = theme.fg("dim", " · Ctrl+O")` (literal `Ctrl+O` text matches existing hints across `src/tui/render.ts`).
  - Priority order and progressive width fitting within `innerWidth` (reserving room for `counts` and `Ctrl+O` before the optional `${glyph} Async: ` decoration, fitting running labels in remaining space with `…` when label text is clipped or omitted, and dropping `hint` only when `counts` plus `hint` cannot fit even without decoration):
    1. Normalize every running label before measuring or budgeting by replacing `\t` with three spaces (`"   "`) and `/\r\n|\r|\n/g` with a single space (`" "`), then join with `", "`.
    2. Try `prefix = fullPrefix`, then `prefix = compactPrefix`:
       - If running labels exist: compute `labelBudget = innerWidth - visibleWidth(prefix) - visibleWidth(hint) - visibleWidth(" · ")`. If `labelBudget >= 1`, compute `fittedLabels = visibleWidth(labelsJoined) <= labelBudget ? labelsJoined : labelBudget === 1 ? "…" : truncLine(labelsJoined, labelBudget)` and return `${prefix} · ${fittedLabels}${hint}`.
       - If no running labels exist: if `visibleWidth(prefix) + visibleWidth(hint) <= innerWidth`, return `${prefix}${hint}`.
    3. If running labels exist and neither prefix leaves `labelBudget >= 1`:
       - If `visibleWidth(compactPrefix) + visibleWidth("…") + visibleWidth(hint) <= innerWidth`, return `${compactPrefix}…${hint}` (omitted labels marked with ellipsis).
       - Else if `visibleWidth(compactPrefix) + visibleWidth(hint) <= innerWidth`, return `${compactPrefix}${hint}`.
    4. Otherwise (`compactPrefix` plus `hint` cannot fit in `innerWidth`), drop the hint and ellipsize counts: return `innerWidth === 1 ? "…" : truncLine(compactPrefix, innerWidth)`.

### 4. Shared line-fitting boundary

- Add `fitWidgetLine(line: string, width: number, paddingX: number): string` in `src/tui/render.ts`:
  - If `width <= 0`, return `""`.
  - Normalize terminal-unsafe characters before measuring or truncating: replace `\t` with three spaces (`"   "`) and `/\r\n|\r|\n/g` (CRLF, bare CR, and LF) with a single space (`" "`) so no activity text, tool output, or label moves the terminal cursor past measured width or manufactures an extra physical row.
  - Compute `innerWidth = Math.max(1, width - paddingX * 2)`.
  - Compute `fitted`: if `visibleWidth(cleaned) <= innerWidth`, keep `cleaned`; else if `innerWidth === 1`, set `fitted = "…"`; else set `fitted = truncLine(cleaned, innerWidth)`.
  - Prepend `" ".repeat(paddingX)` to `fitted` on the shared return path (so overflowing rows at `width = 3` keep their 1-cell left padding as `" …"`, matching non-overflowing width-3 rows; right padding is omitted because Pi renders each string on its own row and omitting trailing spaces keeps `visibleWidth(out) <= paddingX + innerWidth <= width`).

### 5. Moving parts

- Remove: `Container` and `new Text(line, 1, 0)` wrapping plus eager `getTermWidth()` capture in `buildWidgetComponent` (`src/tui/render.ts`); eager `ctx.ui.getToolsExpanded?.() ?? false` capture in `renderWidget` (`src/tui/render.ts`).
- Add: `oneLineAsyncWidget?: boolean` on `ExtensionConfig` and `SubagentState` (`src/shared/types.ts`); `oneLineAsyncWidget: "boolean"` in `EXTENSION_SETTING_TYPES` (`src/agents/agents.ts`); `state.oneLineAsyncWidget = config.oneLineAsyncWidget === true` in `session_start` plus `oneLineAsyncWidget` in the file-header settings example (`src/extension/index.ts`); `{ oneLine: state.oneLineAsyncWidget }` forwarding in `rerenderWidget` (`src/runs/background/async-job-tracker.ts`); `options?: { oneLine?: boolean }` and captured `ui` reference on `renderWidget`, inline `{ render(width), invalidate() }` component in `buildWidgetComponent`, raw status classifier, `summarizeAsyncWidget`, `buildOneLineWidgetRow`, and `fitWidgetLine` (`src/tui/render.ts`); unit and integration tests in `test/unit/execution-backend-project-settings.test.ts`, `test/unit/settings-session-start.test.ts`, and `test/integration/render-widget.test.ts`; documentation updates in `doc/configuration.md`, `doc/agents-and-chains.md`, and `CHANGELOG.md`.

### 6. Paid or external actions

None are needed for implementation or verification. All tests run locally (`env -u PI_CODING_AGENT_DIR npm run test:unit`, `npm run test:integration`, `npm run test:all`).

## Errors and edge cases

- **Non-boolean or absent `subagents.oneLineAsyncWidget`:** Absent keys stay absent in `readSubagentSettings` and `resolveExtensionConfig` (so a nearer layer omitting the key never masks a lower `true`); the effective `false` default applies at session start. Values such as `"true"`, `1`, `null`, or `{}` produce `readSubagentSettings`'s warning naming the file path and key, drop only `oneLineAsyncWidget`, preserve all sibling keys, and allow any valid lower-precedence layer to take effect (or default to `false` at session start when none exists).
- **Zero and tiny widths (`width <= 0`, `width = 1`, `width = 2`, `width = 3`):** At `width <= 0`, `fitWidgetLine` returns `""` (`visibleWidth("") === 0 <= 0`). At `width = 1` or `2`, `paddingX = 0` so no horizontal padding is added, and wide graphemes (CJK/emoji of width 2) at `width = 1` degrade to `"…"` (`visibleWidth("…") === 1 <= 1`). At `width = 3` (`paddingX = 1, innerWidth = 1`), overflowing rows select `"…"` as the fitted inner text and still prepend the 1-cell left margin (`" …"`, `visibleWidth === 2 <= 3`), matching non-overflowing width-3 rows.
- **Narrow containers vs wide `process.stdout.columns`:** With `process.stdout.columns = 140` and `render(48)`, every row in all four combinations (default/one-line x collapsed/expanded) is computed at `innerWidth = 46`, clamped via `fitWidgetLine`, and satisfies `visibleWidth(line) <= 48` with zero wrapped lines. At narrow one-line widths where decorated counts plus `Ctrl+O` exceed `innerWidth` (such as `width = 48` / `innerWidth = 46` with 1 running and 1 queued), dropping the `${glyph} Async: ` decoration preserves counts, `Ctrl+O`, and ellipsized running labels. Calling `render(120)` and then `render(40)` on the same component recomputes for each width.
- **Live `Ctrl+O` toggle without re-registering:** Flipping `ui.getToolsExpanded()` from `false` to `true` and back to `false` on the same component switches between the one-line summary and the full expanded layout (including live stop-target IDs for active jobs and retained roots) on the next `render(width)` call without re-entering `ctx.ui`'s runner-active getter.
- **Embedded control characters, tabs, and ANSI codes:** Labels, activity strings, or child output containing `\t` (expanded to 3 spaces), `\r`, `\n`, `\r\n` (normalized to a single space), ANSI color escapes, or multi-cell graphemes never advance the cursor past measured width, never overwrite column 0, never split into additional physical rows, and never exceed `width` in display columns.
- **Unstarted chain steps, raw status aliases, large job counts, and nested descendants:** Chain jobs count stored `"pending"` step rows once and count 1 `queued` unit per uninstantiated `chainStepCount` span via `buildAsyncChainStepSpans`. Stored `"completed"` counts as `done`, and `"interrupted"` (including projected paused nested steps) counts as `paused`. More than `MAX_WIDGET_JOBS` background jobs are all included in one-line counts and labels. Across both running and terminal jobs plus `retainedRoots`, attached (`step.children`) and unattached (`job.nestedChildren` / `node.children`) descendants replace their owning step/run rather than double-counting, each nested leaf is counted once by stable identity even when aliased across views, and distinct workers with the same name both count and appear in running labels.
- **Empty snapshot:** When both `jobs` and `retainedRoots` are empty, `renderWidget` clears the widget via `ctx.ui.setWidget(WIDGET_KEY, undefined)`.

## Tests

- `settings.json#subagents.oneLineAsyncWidget` remains absent (`undefined` / `{}`) in `resolveExtensionConfig` when unset, resolves nearest-wins across profile (`true`) and project (`false`), and warns and drops non-boolean values while preserving sibling keys and lower valid layers - `test/unit/execution-backend-project-settings.test.ts`
- `session_start` wires `oneLineAsyncWidget` end-to-end through the tracker: emitting the background-start event (`SUBAGENT_ASYNC_STARTED_EVENT`) on the harness event bus installs a widget factory via `ctx.ui.setWidget(WIDGET_KEY, factory)` whose collapsed `render(width)` returns 1 line when `ctx.cwd` resolves `oneLineAsyncWidget: true` and the multi-line default layout when `false` or unset - `test/unit/settings-session-start.test.ts`
- With `oneLineAsyncWidget` unset or `false`, collapsed (including compact single-job via `compactSingleWidgetLines` and multi-job) and expanded async widget layouts match logical baseline rows at a width where nothing truncates, preserving existing content and row selection - `test/integration/render-widget.test.ts`
- With `oneLineAsyncWidget: true` and collapsed tools, `render(width)` returns 1 line across single, parallel, chain (stored `"pending"` rows and uninstantiated `chainStepCount` spans), raw status aliases (`"completed"` -> `done`, `"interrupted"` -> `paused` on stored steps and nested projection), multi-run (> `MAX_WIDGET_JOBS`), nested leaves across both running and terminal jobs plus `retainedRoots` (attached and unattached children, identity deduplication across views, distinct workers with duplicate names both counted, `nestedRunName` labels), and the one-cell-short narrow boundary (e.g., `width = 48` / `innerWidth = 46` with 1 running and 1 queued) asserting counts, `Ctrl+O` hint, and ellipsis truncation - `test/integration/render-widget.test.ts`
- With `oneLineAsyncWidget: true`, toggling `getToolsExpanded()` `false -> true -> false` on the same widget component switches live between the one-line summary and the full expanded layout (preserving stop-target IDs) without re-calling `setWidget` - `test/integration/render-widget.test.ts`
- Across all four layout combinations (default/one-line x collapsed/expanded), rendering at `width = 48` with `process.stdout.columns = 140`, resizing on the same component (`120 -> 40 -> 24 -> 10 -> 3 -> 2 -> 1 -> 0`, checking width-3 left padding consistency), and passing `\t`, bare `\r`, `\r\n`, ANSI escapes, and wide CJK/emoji labels produces the exact logical row count (no extra wrapped rows), no embedded `\r`/`\n` breaks, and `visibleWidth(line) <= width` on every line - `test/integration/render-widget.test.ts`
- Empty `jobs` and `retainedRoots` clear `WIDGET_KEY` with `undefined` - `test/integration/render-widget.test.ts`
- `doc/configuration.md`, `doc/agents-and-chains.md`, and `CHANGELOG.md` document `oneLineAsyncWidget` and render-width fitting - none: documentation files verified directly by file inspection rather than runtime tests

## Documentation impact
- Feature / user-facing docs introduced: none
- Materially amended existing docs: `doc/configuration.md` (Operations / tunable parameters: documents `subagents.oneLineAsyncWidget`, default `false`, one-line collapsed format, `Ctrl+O` expansion, and render-width fitting), `CHANGELOG.md` (Operations / tunable parameters: adds `## [Unreleased]` entry for `subagents.oneLineAsyncWidget` and render-width fitting with trailing `(#88)`)
- Derived / memory docs invalidated: `doc/agents-and-chains.md` (updates the 16-key `settings.json#subagents` enumeration at line 91 to 17 keys including `oneLineAsyncWidget`, notes the render-width fitting behavior, and links to `doc/configuration.md` for full widget layout details)

Evaluated under `documentation-impact.md`: dropped `doc/observability.md` (default compact-widget description stays accurate; `doc/configuration.md` owns opt-in settings) and `README.md` (Configuration section already delegates all `subagents.*` keys to `doc/configuration.md`).

## Out of scope

- Reducing repeated lines in the default (`oneLineAsyncWidget: false`) collapsed async widget layout.
- Reading custom Pi keybinding remappings to replace the literal `Ctrl+O` hint string.
- Live-watching `settings.json` for mid-session changes to `oneLineAsyncWidget` without `/reload` or a new session.
- Modifying `getTermWidth()` callers for foreground tool-result rendering or changing `buildWidgetLines`'s existing signature and return behavior.
- Changing child stop-target resolution or the expanded widget's live stop-ID budget policy.
