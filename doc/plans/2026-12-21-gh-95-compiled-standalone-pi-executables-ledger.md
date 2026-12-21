# Ledger - loop engine
**Spec:** `doc/specs/2026-12-21-gh-95-compiled-standalone-pi-executables.md`
base: 09d9247d89b31bcd856779202d90bef4c8695bfc
verification: env -u PI_CODING_AGENT_DIR npm run test:all
checks: commands
iterations: 1
allowance: 10
returned: seed | home | bd8f618bfcc6dae48a9755ce81de2fd66303343c

| row | status | attempts | evidence |
|---|---|---|---|
| 1 | open | 0 | timeout -k 30 60 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --test test/unit/pi-spawn-install-root.test.ts; 7 passed, 4 failed; capture requires a manifest and JS entry and accepts unsupported hosts |
| 2 | open | 0 | |
| 3 | open | 0 | |
| 4 | open | 0 | |
| 5 | open | 0 | |
| 6 | open | 0 | timeout -k 30 60 env -u PI_CODING_AGENT_DIR node --import ./test/support/isolate-test-env.mjs --test test/unit/doctor.test.ts; 4 passed, 1 failed; doctor omits the compiled Pi runtime line |
| 7 | open | 0 | |
| 8 | open | 0 | |
| 9 | open | 0 | timeout -k 30 10 python3 -c 'assert (lambda doc: "Single-file Pi binaries and hosts" not in doc and all(term in doc for term in ("Pi-Bolt", "BUN_BE_BUN=1", "settings.npmCommand", "manifest-less", "PATH", "Node", "CLI", "SDK")))(open("README.md").read())'; README still declares single-file Pi binaries unsupported |

## Decisions
row 0 done | seeded 3 rows, closed 0 on baseline | 1
