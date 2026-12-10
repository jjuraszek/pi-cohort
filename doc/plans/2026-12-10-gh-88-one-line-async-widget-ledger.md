# Ledger - loop engine
**Spec:** `doc/specs/2026-12-10-gh-88-one-line-async-widget.md`
base: 3e4665f44ea66a574b67c52534eae6d77b4a0e43
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 2
allowance: 10
returned: 1 | home | 11c05f2061cb3b481e8e6d55a529bb3df86704b7

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 60 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --test test/unit/execution-backend-project-settings.test.ts; 52 passed; 0 failed |
| 2 | open | 0 | |
| 3 | open | 0 | |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | timeout -k 30 30 node -e 'import("node:fs").then(function(fs) { if (!["doc/configuration.md", "doc/agents-and-chains.md", "CHANGELOG.md"].every(function(p) { return fs.readFileSync(p, "utf8").includes("oneLineAsyncWidget") })) process.exit(1) })'; exit 1 (oneLineAsyncWidget missing from docs) |

## Decisions
row 0 done | seeded 2 rows, closed 0 on baseline | start with row 1
row 1 done | Added oneLineAsyncWidget boolean setting to ExtensionConfig, SubagentState, EXTENSION_SETTING_TYPES, and session_start | Reuse ExtensionConfig.oneLineAsyncWidget and state.oneLineAsyncWidget in async-job-tracker and renderWidget
