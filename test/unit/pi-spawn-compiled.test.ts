import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { isAsyncAvailable, spawnRunner } from "../../src/runs/background/async-execution.ts";
import { getHelperScriptCommand } from "../../src/runs/shared/jiti-cli.ts";
import { PiRuntimeLaunchError } from "../../src/runs/shared/pi-spawn.ts";
import { getAsyncConfigPath } from "../../src/shared/types.ts";
import { createMockPi } from "../support/mock-pi.ts";

for (const field of ["nodeExecPath", "piEntryPath", "execPath"] as const) {
	test(`runner checks ${field} before resolving helpers or writing config`, t => {
		const pi = createMockPi();
		t.after(() => pi.uninstall());
		const missing = path.join(pi.dir, field);
		const runtime = field === "execPath" ? { kind: "bun-binary" as const, execPath: missing } : { ...pi.runtime, [field]: missing };
		const unexpected = t.mock.fn(() => assert.fail("attempted helper resolution or launch"));
		const suffix = `removed-${field}`;
		assert.throws(() => spawnRunner({ runtime }, suffix, pi.dir, pi.dir, {
			ensureJiti: unexpected, hostAliases: unexpected, spawnImpl: unexpected,
		}), error => error instanceof PiRuntimeLaunchError && error.message.includes(missing));
		assert.equal(unexpected.mock.callCount(), 0);
		assert.equal(fs.existsSync(getAsyncConfigPath(suffix)), false);
	});
}

test("compiled helpers require a successful bounded Bun probe, then recheck availability even on cache hits", t => {
	const pi = createMockPi();
	t.after(() => pi.uninstall());
	const execPath = path.join(pi.dir, "pi-bin");
	fs.writeFileSync(execPath, "", { mode: 0o755 });
	const runtime = { kind: "bun-binary", execPath } as const;
	const probeScript = fileURLToPath(new URL("../../src/runs/shared/bun-probe.ts", import.meta.url));
	assert.equal(fs.existsSync(probeScript), true);
	let capturedArgs: string[] = [];
	const probe = t.mock.method(childProcess, "spawnSync", (file, args, options) => {
		assert.equal(file, execPath);
		assert.deepEqual(args, ["-b", "--no-env-file", probeScript]);
		capturedArgs = [...args];
		assert.equal(options.env.BUN_BE_BUN, "1");
		assert.equal(options.timeout, 5000);
		assert.equal(options.killSignal, "SIGKILL");
		assert.equal(options.windowsHide, true);
		return { status: 0, stdout: "pi-cohort-bun:1.4.3-canary.1+build" };
	});
	syncBuiltinESMExports();
	t.after(() => { probe.mock.restore(); syncBuiltinESMExports(); });
	assert.equal(isAsyncAvailable(runtime), true);
	const suffix = "unsupported-bun";
	const failures = [
		{ status: 0, stdout: "1.10.0" },
		{ status: 0, stdout: "pi-cohort-bun:" },
		{ status: 0, stdout: "pi-cohort-bun:1.4.3\n" },
		{ status: 1, stdout: "pi-cohort-bun:1.4.3" },
		{ status: null, stdout: "", error: new Error("timeout") },
	];
	for (const result of failures) {
		probe.mock.mockImplementationOnce(() => result);
		assert.throws(() => spawnRunner({ runtime }, suffix, pi.dir, pi.dir, { spawnImpl: () => assert.fail("unexpected helper launch") }),
			error => error instanceof PiRuntimeLaunchError && error.message.includes(execPath) && error.message.includes("BUN_BE_BUN"));
		assert.equal(fs.existsSync(getAsyncConfigPath(suffix)), false);
	}
	const command = () => getHelperScriptCommand("run helper.ts", ["config file"], runtime, { aliases: true });
	assert.deepEqual(command(), { command: execPath, args: ["run helper.ts", "config file"], env: { BUN_BE_BUN: "1" } });
	command();
	fs.unlinkSync(execPath);
	assert.equal(isAsyncAvailable(runtime), false);
	assert.throws(command, PiRuntimeLaunchError);
	assert.equal(probe.mock.callCount(), failures.length + 1);
	const parsed = parseArgs(capturedArgs);
	assert.equal(parsed.diagnostics.some(diagnostic => diagnostic.type === "error"), true);
	assert.deepEqual(parsed.messages, []);
	assert.deepEqual(parsed.fileArgs, []);
});
