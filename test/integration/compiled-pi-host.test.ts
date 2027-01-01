import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChildHostController } from "../../src/execution-backend/child-host-controller.ts";
import { createConformanceBackend } from "../../src/execution-backend/testkit.ts";
import { spawnRunner } from "../../src/runs/background/async-execution.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { ensureJitiCliPath, getHelperScriptCommand } from "../../src/runs/shared/jiti-cli.ts";
import { capturePiRuntime, PiRuntimeLaunchError } from "../../src/runs/shared/pi-spawn.ts";
import { getAsyncConfigPath, RESULTS_DIR } from "../../src/shared/types.ts";
import { createEventBus, createMockPi, createTempDir, makeAgent, makeMinimalCtx, removeTempDir } from "../support/helpers.ts";

function compiledHost(t: TestContext, { interpreter = true } = {}) {
	const cwd = fs.realpathSync.native(createTempDir("compiled pi "));
	const decoy = createMockPi();
	decoy.install();
	t.after(() => {
		decoy.uninstall();
		removeTempDir(cwd);
	});
	const script = path.join(cwd, "pi-bin.mjs");
	fs.writeFileSync(script, `#!${process.execPath}
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
if (${interpreter} && process.env.BUN_BE_BUN === "1") {
	const [script] = process.argv.splice(1, 1);
	while (process.argv[1] === "-b" || process.argv[1] === "--no-env-file") process.argv.splice(1, 1);
	if (process.argv[1] === "--eval") {
		console.error("error: --eval can't be used with this executable because --trim removed the feature it needs");
		process.exit(1);
	}
	process.versions.bun = "1.4.3";
	if (process.platform === "win32") {
		for (const method of ["spawn", "execFile"]) {
			const launch = childProcess[method];
			childProcess[method] = (file, args, ...rest) => launch(file, file === process.execPath ? [script, ...args] : args, ...rest);
		}
		syncBuiltinESMExports();
	}
	await import(pathToFileURL(process.argv[1]).href);
} else if (process.argv[2] === "--version") {
	console.log("1.10.0");
} else if (process.argv.slice(2).some(arg => arg === "-b" || arg === "--eval" || arg === "--no-env-file")) {
	console.error("Error: Unknown option");
	process.exit(1);
} else if (process.argv[2] === "--export") {
	const [, , , session, output] = process.argv;
	if (session.endsWith("fail.jsonl")) {
		console.error("cannot render session");
		process.exit(17);
	}
	fs.writeFileSync(output, "<html>" + fs.readFileSync(session, "utf8") + "</html>");
} else {
	fs.appendFileSync(${JSON.stringify(path.join(cwd, "prompt-calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
	if (process.argv.includes("--session")) {
		const session = process.argv[process.argv.indexOf("--session") + 1];
		if (fs.existsSync(session + ".migrated")) fs.writeFileSync(session, fs.readFileSync(session + ".migrated"));
	}
	process.env.MOCK_PI_QUEUE_DIR = ${JSON.stringify(cwd)};
	await import(${JSON.stringify(new URL("../support/mock-pi-script.mjs", import.meta.url).href)});
}
`, { mode: 0o755 });
	fs.writeFileSync(path.join(cwd, "default-response.json"), JSON.stringify({ output: "compiled child completed" }));
	let execPath = script;
	if (process.platform === "win32") {
		// Windows does not honor shebangs. Give the copied interpreter the same script at spawn.
		execPath = path.join(cwd, "pi-bin.exe");
		fs.copyFileSync(process.execPath, execPath);
		for (const method of ["spawn", "spawnSync"] as const) {
			const spawn = childProcess[method];
			const hook = t.mock.method(childProcess, method, (file, args, options) =>
				spawn(file, file === execPath ? [script, ...args] : args, options));
			t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
		}
		syncBuiltinESMExports();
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

test("compiled Pi ignoring BUN_BE_BUN cannot launch helpers or publish runner config", async t => {
	const { cwd, execPath } = compiledHost(t, { interpreter: false });
	const runtime = { kind: "bun-binary", execPath } as const;
	assert.throws(() => getHelperScriptCommand("helper.ts", [], runtime), PiRuntimeLaunchError);
	const id = path.basename(cwd);
	const spawnImpl = t.mock.fn(() => assert.fail("unexpected runner launch"));
	assert.throws(() => spawnRunner({ runtime }, id, cwd, cwd, { spawnImpl }), PiRuntimeLaunchError);
	assert.equal(spawnImpl.mock.callCount(), 0);
	assert.equal(fs.existsSync(getAsyncConfigPath(id)), false);
	if (process.platform === "win32") return;
	const backend = createConformanceBackend();
	await assert.rejects(createChildHostController({
		runtime, backend, runId: "run", childId: "child", cwd, signal: AbortSignal.timeout(5_000),
	}), PiRuntimeLaunchError);
	assert.equal(backend.state.lastRequest, undefined);
	assert.equal(fs.existsSync(path.join(cwd, "prompt-calls.log")), false);
});

test("compiled Bun host without --eval support launches helpers via script probe", t => {
	const { execPath } = compiledHost(t);
	const evalProbe = childProcess.spawnSync(execPath, ["--eval", "process.stdout.write('ok')"], {
		env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf8",
	});
	assert.notEqual(evalProbe.status, 0);
	assert.match(evalProbe.stderr, /--eval.*--trim/);
	const runtime = { kind: "bun-binary", execPath } as const;
	assert.deepEqual(getHelperScriptCommand("helper.ts", ["arg"], runtime), {
		command: execPath, args: ["helper.ts", "arg"], env: { BUN_BE_BUN: "1" },
	});
});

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

test("compiled external host runs the child as Pi without Node on PATH", { skip: process.platform === "win32", timeout: 15_000 }, async t => {
	const { cwd, execPath, decoy } = compiledHost(t);
	process.env.PATH = process.env.PATH!.split(path.delimiter)[0];
	const backend = createConformanceBackend();
	const controller = await createChildHostController({
		runtime: { kind: "bun-binary", execPath }, backend, runId: "run", childId: "child", cwd, signal: AbortSignal.timeout(5_000),
	});
	try {
		const { command, args, environment } = backend.state.lastRequest!;
		const host = childProcess.spawn(command, args, { cwd, env: environment, stdio: "ignore", timeout: 10_000 });
		const exit = once(host, "exit");
		await controller.ready;
		const result = await controller.startAttempt({
			attemptId: "attempt", command: execPath, args: ["--no-session"], cwd, environment: { PATH: environment.PATH, BUN_BE_BUN: "1" },
		});
		assert.deepEqual(result, { status: 0, signal: null });
		assert.equal(fs.readdirSync(cwd).filter(name => name.startsWith("call-")).length, 1);
		assert.equal(decoy.callCount(), 0);
		await controller.shutdown();
		assert.deepEqual(await exit, [0, null]);
	} finally {
		controller.dispose();
		await controller.releaseObserver();
	}
});

async function completedBackground(start, resultsDir = RESULTS_DIR, timeout = 15_000) {
	assert.ok(start.details?.asyncId, start.content[0].text);
	const { asyncId, asyncDir } = start.details;
	const resultPath = path.join(resultsDir, `${asyncId}.json`);
	const deadline = Date.now() + timeout;
	while (!fs.existsSync(resultPath)) {
		if (Date.now() >= deadline) assert.fail(`No result for ${asyncId}: ${fs.readFileSync(path.join(asyncDir, "runner.log"), "utf8")}`);
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
	const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8"));
	assert.equal(result.state, "complete", result.summary);
	assert.equal(status.state, "complete");
	assert.deepEqual(status.runtime, result.runtime);
	return result;
}

test("compiled background and resume run without Node or Pi packages on PATH", async t => {
	const host = compiledHost(t);
	process.env.PATH = process.env.PATH!.split(path.delimiter)[0]; // decoy only, restored by uninstall
	const initial = await completedBackground(await host.execute({ ...first, async: true }));
	const resumed = await completedBackground(await host.execute({ action: "resume", id: initial.id, message: "Continue" }));
	for (const result of [initial, resumed]) {
		assert.deepEqual(result.runtime, { kind: "bun-binary", execPath: host.execPath });
		assert.equal(result.results[0].output, "compiled child completed");
	}
	assert.notEqual(initial.id, resumed.id);
	assert.equal(host.decoy.callCount(), 0);
});

for (const filename of ["fork.jsonl", "fail.jsonl"]) {
	test(`compiled share preserves the completed legacy fork result: ${filename}`, async t => {
		const { cwd, execPath, decoy } = compiledHost(t);
		process.env.PATH = process.env.PATH!.split(path.delimiter)[0];
		const sessionFile = path.join(cwd, filename);
		const prefix = [
			{ type: "session", version: 1, id: "legacy", cwd },
			{ type: "message", message: { role: "hookMessage", content: "history" } },
			{ type: "compaction", firstKeptEntryIndex: 1, summary: "fork" },
		];
		const save = (file: string) => fs.writeFileSync(file, prefix.map(entry => JSON.stringify(entry)).join("\n") + "\n");
		save(sessionFile);
		const { migrateSessionEntries } = await import("@earendil-works/pi-coding-agent");
		migrateSessionEntries(prefix);
		save(`${sessionFile}.migrated`);
		const id = path.basename(cwd);
		const config = { id, cwd, runtime: { kind: "bun-binary", execPath } as const, asyncDir: cwd, sessionDir: cwd,
			resultPath: path.join(cwd, `${id}.json`), steps: [{ ...first, sessionFile }], share: true, placeholder: "{previous}" };
		const { pid, error } = spawnRunner(config, id, cwd, cwd);
		assert.ok(pid, error);
		const result = await completedBackground({ details: { asyncId: id, asyncDir: cwd }, content: [{ text: id }] }, cwd);
		assert.equal(result.results[0].output, "compiled child completed");
		assert.doesNotMatch(fs.readFileSync(path.join(cwd, "events.jsonl"), "utf8"), /subagent\.child\.accounting/);
		if (filename === "fail.jsonl") {
			assert.match(result.shareError, /exit 17.*cannot render session/);
		} else {
			assert.match(result.shareError, /GitHub CLI/);
			assert.match(fs.readFileSync(path.join(cwd, "fork.html"), "utf8"), /compiled child completed/);
		}
		assert.equal(decoy.callCount(), 0);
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
	return { cwd, dispatch, executable, root, env, agentDir };
}

test("live pi-bolt rejects dispatch after renaming a disposable executable", { skip: !live }, t => {
	const { cwd, dispatch, executable, root } = liveHost(t, "pi-bolt", true);
	const result = dispatch({ agent: "probe", task: "Reply COHORT_OK", async: true, cwd });
	assert.equal(result.isError, true);
	assert.ok(result.content[0].text.includes(`Cannot launch compiled Pi executable ${executable}`), result.content[0].text);
	assert.equal(fs.existsSync(path.join(root, "decoy-started")), false);
});

for (const name of ["pi", "pi-bolt"] as const) {
	test(`live ${name} packed install registers subagent and reloads a backend`, { skip: !live, timeout: 180_000 }, t => {
		const { cwd, executable, root, env, agentDir } = liveHost(t, name);
		const filename = childProcess.execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", root], {
			cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 20_000,
		}).trim();
		function run(command: string, args: string[], extraEnv = {}) {
			const result = childProcess.spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 50_000 });
			assert.equal(result.status, 0, String(result.error ?? (result.stderr + result.stdout)));
			assert.doesNotMatch(result.stderr + result.stdout, /Host-provided extension packages/i);
			return result.stdout;
		}
		run(executable, ["install", `npm:pi-cohort@file:${path.join(root, filename)}`]);
		const modules = path.join(agentDir, "npm", "node_modules");
		const installed = path.join(modules, "pi-cohort");
		assert.equal(fs.existsSync(path.join(modules, "typebox")), false);
		const driver = path.join(root, "inspect.ts");
		fs.writeFileSync(driver, `import fs from "node:fs";
export default function (pi) {
	pi.on("session_start", (_, ctx) => {
		const tool = pi.getAllTools().find(tool => tool.name === "subagent");
		fs.writeFileSync("session.json", JSON.stringify({ extension: tool?.sourceInfo.path, execPath: process.execPath }));
		ctx.shutdown();
	});
}`);
		run(executable, ["--mode", "rpc", "-e", driver]);
		const session = JSON.parse(fs.readFileSync(path.join(cwd, "session.json"), "utf8"));
		assert.equal(session.extension, path.join(installed, "src/extension/index.ts"));

		// Probe outside Pi's module loader so its virtual peers cannot hide a missing dependency.
		const probe = path.join(root, "reload.ts");
		const backend = createConformanceBackend();
		fs.writeFileSync(probe, `import { reloadExecutionBackend } from ${JSON.stringify(path.join(installed, "src/execution-backend/reload.ts"))};
import { validateStructuredOutputValue } from ${JSON.stringify(path.join(installed, "src/runs/shared/structured-output.ts"))};
async function main() {
	const backend = await reloadExecutionBackend(${JSON.stringify(backend.name)}, ${JSON.stringify({
			protocolVersion: backend.protocolVersion, packageJsonUrl: pathToFileURL(path.join(installed, "package.json")).href,
			publicSubpath: "./execution-backend-testkit", factoryExport: "createConformanceBackend",
		})});
	console.log((await backend.detect()).available, validateStructuredOutputValue({ format: "email" }, "bad").status);
}
main();`);
		const jiti = ensureJitiCliPath(installed);
		assert.ok(jiti);
		const output = name === "pi-bolt" ? run(session.execPath, [probe], { BUN_BE_BUN: "1" }) : run(session.execPath, [jiti, probe]);
		assert.equal(output.trim(), "true invalid");
	});

	test(`live ${name} doctor reports the captured runtime`, { skip: !live }, t => {
		const { dispatch, executable } = liveHost(t, name);
		const report = dispatch({ action: "doctor" }).content[0].text;
		const target = name === "pi-bolt"
			? `compiled Pi executable ${path.join(path.dirname(fs.realpathSync.native(executable)), "pi-bin")}`
			: `${process.execPath} /`;
		assert.ok(report.includes(`- runtime: ${target}`), report);
		assert.match(report, /^- async support: available$/m);
		assert.doesNotMatch(report, /runtime capture: failed/);
	});

	test(`live ${name} share exports local HTML without publishing`, { skip: !live, timeout: 220_000 }, async t => {
		const { cwd, dispatch, root } = liveHost(t, name);
		const start = dispatch({ agent: "probe", task: "Reply exactly COHORT_OK", async: true, share: true, context: "fresh", cwd });
		const resultsDir = path.join(root, path.basename(path.dirname(RESULTS_DIR)), path.basename(RESULTS_DIR));
		const result = await completedBackground(start, resultsDir, 90_000);
		assert.match(result.shareError, /GitHub CLI/);
		const { sessionDir } = JSON.parse(fs.readFileSync(path.join(start.details.asyncDir, "status.json"), "utf8"));
		const html = path.join(sessionDir, `${path.basename(result.sessionFile, ".jsonl")}.html`);
		assert.match(fs.readFileSync(html, "utf8"), /<html/i);
	});

	test(`live ${name} background, status and resume`, { skip: !live, timeout: 300_000 }, async t => {
		const { cwd, dispatch, root } = liveHost(t, name);
		const resultsDir = path.join(root, path.basename(path.dirname(RESULTS_DIR)), path.basename(RESULTS_DIR));
		const initial = await completedBackground(dispatch({ agent: "probe", task: "Reply exactly COHORT_OK", async: true, cwd }), resultsDir, 90_000);
		assert.equal(initial.runtime.kind, name === "pi" ? "node" : "bun-binary");
		assert.match(initial.results[0].output, /COHORT_OK/);
		const status = dispatch({ action: "status", id: initial.id });
		assert.match(status.content[0].text, /complete/i);
		const resumed = await completedBackground(dispatch({ action: "resume", id: initial.id, message: "Reply exactly RESUMED_OK" }), resultsDir, 90_000);
		assert.deepEqual(resumed.runtime, initial.runtime);
		assert.match(resumed.results[0].output, /RESUMED_OK/);
	});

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
