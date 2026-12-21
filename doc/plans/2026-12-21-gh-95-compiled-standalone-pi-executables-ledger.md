# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-95-compiled-standalone-pi-executables.md`
base: 09d9247d89b31bcd856779202d90bef4c8695bfc
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 3
allowance: 10
returned: 2 | home | 0d3bc563dd2771144b5eb6b6a81766b5e1cd20d1

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | done | 1 | timeout -k 30 90 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/pi-spawn-install-root.test.ts test/unit/pi-spawn.test.ts test/unit/nested-events.test.ts test/integration/compiled-pi-host.test.ts; 69 passed, 0 failed, 2 opt-in skipped; PI_COHORT_LIVE=1 single, parallel and structured chain passed on pi and pi-bolt separately with configured credentials; pi-bolt used PATH=/usr/bin:/bin without node or gh |
| 2 | done | 1 | timeout -k 30 90 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/pi-spawn-compiled.test.ts test/integration/compiled-pi-host.test.ts; 9 passed, 0 failed, 3 opt-in skipped; PI_COHORT_LIVE=1 rename check passed separately on a disposable pi-bolt copy with no PATH decoy launch; 142 async execution, jiti and nested control regression tests passed |
| 3 | open | 0 | |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | timeout -k 30 60 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --test test/unit/doctor.test.ts; 4 passed, 1 failed; doctor omits the compiled Pi runtime line |
| 7 | open | 0 | |
| 8 | done | 0 | timeout -k 30 180 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --import ./test/support/register-loader.mjs --test test/unit/async-resume.test.ts test/integration/runtime-inheritance.test.ts test/integration/runtime-sdk-host.test.ts; 51 passed, 0 failed; CLI and SDK kept the parent installation and rejected missing runtime files |
| 9 | open | 0 | timeout -k 30 10 python3 -c 'assert (lambda doc: "Single-file Pi binaries and hosts" not in doc and all(term in doc for term in ("Pi-Bolt", "BUN_BE_BUN=1", "settings.npmCommand", "manifest-less", "PATH", "Node", "CLI", "SDK")))(open("README.md").read())'; README still declares single-file Pi binaries unsupported |

## Decisions
row 0 done | seeded 3 rows, closed 0 on baseline | 1
row 1 done | Foreground single, parallel and chain dispatches use the captured compiled Pi executable directly and passed on both live hosts. | Reuse the tagged identities and formatPiRuntimeTarget in pi-spawn.ts and the compiledHost and liveHost dispatch fixtures in compiled-pi-host.test.ts.
row 8 done | Verified Node CLI and SDK pinning and rejection of missing runtime files, including revival from legacy Node records. | Use legacyRuntime and runtime in async-resume.test.ts to compare persisted and normalized Node identities.
row 2 done | Foreground and async dispatch name the missing compiled executable and never launch the PATH decoy, including after renaming a live Pi-Bolt copy. | Reuse getHelperScriptCommand in jiti-cli.ts to check the pinned runtime and launch helpers with the returned command, args and env.
