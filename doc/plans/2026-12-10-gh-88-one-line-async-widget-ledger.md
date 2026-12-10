# Ledger - loop engine
**Spec:** `doc/specs/2026-12-10-gh-88-one-line-async-widget.md`
base: 3e4665f44ea66a574b67c52534eae6d77b4a0e43
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 4
allowance: 10
returned: 6 | home | e75c5e6eb6e3a9978b12a083cee5ecb8b8d070da

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --test test/unit/execution-backend-project-settings.test.ts; 52 passed; 0 failed |
| 2 | done | 1 | timeout -k 30 120 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/render-widget.test.ts; 43 passed; 0 failed |
| 3 | done | 0 | timeout -k 30 120 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/render-widget.test.ts; 43 passed; 0 failed |
| 4 | done | 0 | timeout -k 30 120 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/render-widget.test.ts; 43 passed; 0 failed |
| 5 | done | 0 | timeout -k 30 120 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/integration/render-widget.test.ts; 43 passed; 0 failed |
| 6 | done | 1 | timeout -k 30 30 node -e 'import("node:fs").then(function(fs) { if (!["doc/configuration.md", "doc/agents-and-chains.md", "CHANGELOG.md"].every(function(p) { return fs.readFileSync(p, "utf8").includes("oneLineAsyncWidget") })) process.exit(1) })'; exit 0 (all 3 docs updated) |

## Decisions
row 0 done | seeded 2 rows, closed 0 on baseline | start with row 1
row 1 done | Added oneLineAsyncWidget boolean setting to ExtensionConfig, SubagentState, EXTENSION_SETTING_TYPES, and session_start | Reuse ExtensionConfig.oneLineAsyncWidget and state.oneLineAsyncWidget in async-job-tracker and renderWidget
row 2 done | Preserved default collapsed and expanded async widget layouts when oneLineAsyncWidget is unset or false and wired tracker forwarding | Reuse renderWidget options.oneLine and buildWidgetComponent width-aware rendering
row 3 done | Implemented one-line collapsed async widget summary across single, parallel, chain, multi-run, and nested jobs with Ctrl+O hint and ellipsis fitting | Reuse summarizeAsyncWidget and buildOneLineWidgetRow in src/tui/render.ts
row 4 done | Switched one-line widget live to the full expanded layout on Ctrl+O by reading ui.getToolsExpanded inside render(width) | Reuse the cached inline component in buildWidgetComponent
row 5 done | Replaced fixed-width Container/Text wrapping with fitWidgetLine so every widget row fits render(width) without wrapping across resizes and control characters | Reuse fitWidgetLine and normalizeWidgetText in src/tui/render.ts
row 6 done | Documented oneLineAsyncWidget and render-width fitting in doc/configuration.md, doc/agents-and-chains.md, and CHANGELOG.md | nothing new to build on
