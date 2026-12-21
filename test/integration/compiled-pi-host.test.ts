import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { capturePiRuntime } from "../../src/runs/shared/pi-spawn.ts";
import { createEventBus, createMockPi, createTempDir, makeAgent, makeMinimalCtx, removeTempDir } from "../support/helpers.ts";

function compiledHost(t: TestContext) {
	const cwd = fs.realpathSync.native(createTempDir("compiled pi "));
	const decoy = createMockPi();
	decoy.install();
	t.after(() => {
		decoy.uninstall();
		removeTempDir(cwd);
	});
	const script = path.join(cwd, "pi-bin.mjs");
	fs.writeFileSync(script, `#!${process.execPath}
process.env.MOCK_PI_QUEUE_DIR = ${JSON.stringify(cwd)};
await import(${JSON.stringify(new URL("../support/mock-pi-script.mjs", import.meta.url).href)});
`, { mode: 0o755 });
	fs.writeFileSync(path.join(cwd, "default-response.json"), JSON.stringify({ output: "compiled child completed" }));
	let execPath = script;
	if (process.platform === "win32") {
		// Windows does not honor shebangs. Give the copied interpreter the same script at spawn.
		execPath = path.join(cwd, "pi-bin.exe");
		fs.copyFileSync(process.execPath, execPath);
		const spawn = childProcess.spawn;
		const hook = t.mock.method(childProcess, "spawn", (file, args, options) =>
			spawn(file, file === execPath ? [script, ...args] : args, options));
		syncBuiltinESMExports();
		t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
	}
	const executor = createSubagentExecutor({
		captureRuntime: () => capturePiRuntime({ execPath, installRoot: cwd, bunVersion: "1.4.3", argv1: "/$bunfs/root/pi" }),
		pi: { events: createEventBus(), getSessionName: () => undefined },
		state: { baseCwd: cwd, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null,
			grandTotal: { mainCost: 0, syncCostByRun: new Map(), asyncCostByJob: new Map(), externalCostBySource: new Map() } },
		resolveConfig: () => ({}), tempArtifactsDir: cwd, getSubagentSessionRoot: () => cwd, expandTilde: value => value,
		discoverAgents: () => ({ agents: [makeAgent("worker")] }),
	});
	const ctx = makeMinimalCtx(cwd);
	return { cwd, execPath, decoy, execute: params => executor.execute("compiled", params, undefined, undefined, ctx) };
}

const first = { agent: "worker", task: "First" };
const second = { agent: "worker", task: "Second" };
for (const [mode, params, count] of [
	["single", first, 1],
	["parallel", { tasks: [first, second] }, 2],
	["chain", { chain: [first, { ...second, task: "Second {previous}" }] }, 2],
] as const) {
	test(`compiled foreground ${mode} runs the parent binary without a Pi package`, async t => {
		const host = compiledHost(t);
		const result = await host.execute({ ...params, async: false });
		assert.notEqual(result.isError, true, result.content[0].text);
		assert.equal(result.details.results.length, count);
		for (const child of result.details.results) {
			assert.equal(child.exitCode, 0, child.error);
			assert.match(child.finalOutput, /compiled child completed/);
		}
		assert.equal(host.decoy.callCount(), 0);
	});
}

for (const async of [false, true]) {
	test(`compiled dispatch (async: ${async}) refuses a PATH decoy after the executable moves`, async t => {
		const host = compiledHost(t);
		fs.renameSync(host.execPath, `${host.execPath}.old`);
		const result = await host.execute({ ...first, async });
		assert.equal(result.isError, true);
		const message = result.content[0].text;
		assert.ok(message.includes(host.execPath), message);
		assert.match(message, async ? /cannot launch compiled Pi executable/i : /ENOENT/);
		assert.equal(host.decoy.callCount(), 0);
	});
}

// Paid: set PI_COHORT_LIVE=1 and PI_COHORT_LIVE_PROFILE to a configured Pi agent directory.
const live = process.env.PI_COHORT_LIVE === "1" && !process.env.CI;
function liveHost(t: TestContext, host: "pi" | "pi-bolt", renameBeforeDispatch = false) {
	const profile = process.env.PI_COHORT_LIVE_PROFILE;
	assert.ok(profile && path.isAbsolute(profile), "Set PI_COHORT_LIVE_PROFILE to a configured Pi agent directory");
	const { defaultProvider, defaultModel } = JSON.parse(fs.readFileSync(path.join(profile, "settings.json"), "utf8"));
	const auth = path.join(profile, "auth.json");
	assert.ok(defaultModel && JSON.parse(fs.readFileSync(auth, "utf8"))[defaultProvider], "Default model needs configured credentials");
	const binaries = new Map<string, string>();
	for (const name of ["pi", "pi-bolt"]) {
		const file = process.env.PATH?.split(path.delimiter).map(dir => path.resolve(dir, name)).find(file => fs.existsSync(file));
		assert.ok(file, `Missing ${name} on PATH`);
		fs.accessSync(file, fs.constants.X_OK);
		binaries.set(name, file);
	}
	const root = fs.realpathSync.native(createTempDir("cohort-live-"));
	t.after(() => removeTempDir(root));
	const agentDir = path.join(root, "profile");
	const cwd = path.join(root, "work");
	fs.mkdirSync(cwd);
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.symlinkSync(auth, path.join(agentDir, "auth.json"));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider, defaultModel }));
	fs.writeFileSync(path.join(agentDir, "agents", "probe.md"), `---
name: probe
description: Runtime probe
tools: ls
systemPromptMode: replace
---
Return the requested marker only. If structured output is requested, use structured_output.`);
	const env = { HOME: root, PI_CODING_AGENT_DIR: agentDir, TMPDIR: root,
		PATH: host === "pi-bolt" ? "/usr/bin:/bin" : `${path.dirname(process.execPath)}:/usr/bin:/bin` };
	for (const name of host === "pi-bolt" ? ["node", "gh"] : ["gh"]) {
		assert.equal(childProcess.spawnSync(name, ["--version"], { env }).error?.code, "ENOENT", `${name} must be unavailable`);
	}
	let executable = binaries.get(host)!;
	if (renameBeforeDispatch) {
		const source = path.join(path.dirname(fs.realpathSync.native(executable)), "pi-bin");
		executable = path.join(root, "pi-bin");
		fs.copyFileSync(source, executable);
		fs.writeFileSync(path.join(root, "pi"), '#!/bin/sh\ntouch "$HOME/decoy-started"\nexit 1\n', { mode: 0o755 });
		env.PATH = `${root}:${env.PATH}`;
	}
	const extension = fileURLToPath(new URL("../../src/extension/index.ts", import.meta.url));
	const driver = path.join(root, "driver.ts");
	fs.writeFileSync(driver, `import fs from "node:fs";
import register from ${JSON.stringify(extension)};
export default function (pi) {
	let tool;
	register({ ...pi, registerTool(definition) {
		if (definition.name === "subagent") tool = definition;
		pi.registerTool(definition);
	} });
	pi.on("session_start", async (_, ctx) => {
		const params = JSON.parse(fs.readFileSync("request.json", "utf8"));
		${renameBeforeDispatch ? `fs.renameSync(${JSON.stringify(executable)}, ${JSON.stringify(`${executable}.old`)});` : ""}
		const result = await tool.execute("probe", params, AbortSignal.timeout(90000), undefined, ctx);
		fs.writeFileSync("result.json", JSON.stringify(result));
		ctx.shutdown();
	});
}`);
	function dispatch(params: object) {
		const resultFile = path.join(cwd, "result.json");
		fs.rmSync(resultFile, { force: true });
		fs.writeFileSync(path.join(cwd, "request.json"), JSON.stringify(params));
		const run = childProcess.spawnSync(executable, ["--mode", "rpc", "--no-extensions", "-e", driver],
			{ cwd, env, timeout: 120000, encoding: "utf8" });
		assert.ok(run.status === 0 && fs.existsSync(resultFile), String(run.error ?? (run.stderr + run.stdout)));
		return JSON.parse(fs.readFileSync(resultFile, "utf8"));
	}
	return { cwd, dispatch, executable, root };
}

test("live pi-bolt rejects dispatch after renaming a disposable executable", { skip: !live }, t => {
	const { cwd, dispatch, executable, root } = liveHost(t, "pi-bolt", true);
	const result = dispatch({ agent: "probe", task: "Reply COHORT_OK", async: true, cwd });
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes(`Cannot launch compiled Pi executable ${executable}`), result.content[0].text);
	assert.equal(fs.existsSync(path.join(root, "decoy-started")), false);
});

for (const name of ["pi", "pi-bolt"] as const) {
	test(`live ${name} foreground single, parallel and structured chain`, { skip: !live }, t => {
		const { cwd, dispatch } = liveHost(t, name);
		const probe = { agent: "probe", task: "Reply exactly COHORT_OK", cwd };
		const schema = { type: "object", properties: { ok: { const: true } }, required: ["ok"] };
		for (const params of [
			{ ...probe, output: "single.txt" },
			{ tasks: ["one.txt", "two.txt"].map(output => ({ ...probe, output })) },
			{ chain: [{ ...probe, task: 'Call structured_output with {"ok":true}', outputSchema: schema }, probe] },
		]) {
			const result = dispatch({ ...params, async: false, context: "fresh" });
			assert.notEqual(result.isError, true, result.content[0].text);
			assert.equal(result.details.results.length, "agent" in params ? 1 : 2);
			for (const child of result.details.results) assert.equal(child.exitCode, 0, child.error);
			assert.match(result.details.results.at(-1).finalOutput, /COHORT_OK/);
		}
	});
}
