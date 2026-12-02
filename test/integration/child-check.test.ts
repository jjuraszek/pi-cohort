import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, it, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AsyncStatus, SubagentState } from "../../src/shared/types.ts";

// Pin both run roots before any source module captures their paths.
const roots = fs.mkdtempSync(path.join(os.tmpdir(), "child-check-roots-"));
// The detached runner can still hold its working directory after writing its result.
const removeRunnerRoot = (dir: string) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
after(() => removeRunnerRoot(roots));
process.env.PI_CODING_AGENT_DIR = path.join(roots, "agent");
delete process.env.PI_SUBAGENT_BASE_AGENT_DIR;
process.env.TMPDIR = process.env.TEMP = process.env.TMP = roots;

const { default: registerSubagentExtension } = await import("../../src/extension/index.ts");
const { SUBAGENT_CHILD_ENV } = await import("../../src/runs/shared/pi-args.ts");
const { updateBackgroundStopInventory } = await import("../../src/runs/background/run-id-resolver.ts");
const { ASYNC_DIR, LEGACY_ASYNC_DIR, RESULTS_DIR } = await import("../../src/shared/types.ts");
const { registerSlashCommands } = await import("../../src/slash/slash-commands.ts");
const { createSubagentExecutor } = await import("../../src/runs/foreground/subagent-executor.ts");
const { registerExecutionBackend } = await import("../../src/execution-backend/registry.ts");
const { EXECUTION_BACKEND_PROTOCOL_VERSION } = await import("../../src/execution-backend/types.ts");
const { createEventBus, createMockPi, events, makeAgent, makeMinimalCtx, makeParentSessionCtx } = await import("../support/helpers.ts");

function setup(t: TestContext, cwd = process.cwd()) {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const appendEntry = t.mock.fn();
	const pi = {
		registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
		appendEntry, events: createEventBus(), sendMessage: t.mock.fn(), sendUserMessage: t.mock.fn(),
	};
	const session = makeParentSessionCtx(cwd, "test", "current");
	const sessionId = crypto.randomUUID();
	session.sessionManager.getSessionId = () => sessionId;
	const state = {
		baseCwd: session.cwd, currentSessionId: session.sessionManager.getSessionId(),
		foregroundControls: new Map(), asyncJobs: new Map(), retainedNestedRoutes: new Map(),
		grandTotal: { mainCost: 0, syncCostByRun: new Map(), asyncCostByJob: new Map(), externalCostBySource: new Map() },
	};
	registerSlashCommands(pi as ExtensionAPI, state as SubagentState);
	const check = commands.get("child-check");
	assert.ok(check, "register /child-check");
	const notices: string[] = [];
	const complete = t.mock.fn(async () => reply());
	const setStatus = t.mock.fn<(key: string, value: string | undefined) => void>();
	const ctx = {
		...session, hasUI: true,
		ui: { notify: (message: string) => notices.push(message), setStatus },
		modelRegistry: { ...session.modelRegistry, complete },
	};
	return { state, ctx, pi, notices, complete, appendEntry, setStatus, completions: (prefix: string) => check.getArgumentCompletions?.(prefix), check: (args = "") => check.handler(args, ctx as Parameters<typeof check.handler>[1]) };
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

function reply(text = "Progressing\nIt is checking the result.") {
	return { content: [{ type: "text", text }], stopReason: "stop" };
}

function writeRun(t: TestContext, prefix: string, sessionId: string, steps: unknown[], root = ASYNC_DIR) {
	fs.mkdirSync(root, { recursive: true });
	const dir = fs.mkdtempSync(path.join(root, `${prefix}-`));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const id = path.basename(dir);
	fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ runId: id, sessionId, state: "running", steps }));
	return { dir, id };
}

it("bare /child-check notifies without calling the model or saving a card in an empty session", async (t) => {
	const { check, notices, complete, appendEntry } = setup(t);
	await check();
	assert.equal(notices.length, 1);
	assert.match(notices[0], /no inspectable .*child.*running/i);
	assert.equal(complete.mock.callCount(), 0);
	assert.equal(appendEntry.mock.callCount(), 0);
});

function setupExtension(t: TestContext) {
	const registerEntryRenderer = t.mock.fn();
	const appendEntry = t.mock.fn();
	const callbacks = new Map<string, (event?: unknown, ctx?: unknown) => void>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const previous = process.env[SUBAGENT_CHILD_ENV];
	delete process.env[SUBAGENT_CHILD_ENV];
	try {
		registerSubagentExtension({ registerEntryRenderer, appendEntry, events: createEventBus(), on: (name, fn) => callbacks.set(name, fn),
			registerTool() {}, registerMessageRenderer() {}, registerCommand: (name, command) => commands.set(name, command), registerShortcut() {} } as unknown as ExtensionAPI);
	} finally {
		if (previous !== undefined) process.env[SUBAGENT_CHILD_ENV] = previous;
	}
	const shutdown = () => {
		callbacks.get("session_shutdown")!();
		callbacks.delete("session_shutdown");
	};
	t.after(() => { if (callbacks.has("session_shutdown")) shutdown(); });
	return { registerEntryRenderer, appendEntry, commands, shutdown,
		start: (ctx: ReturnType<typeof setup>["ctx"]) => callbacks.get("session_start")!({ type: "session_start" }, {
			...ctx, hasUI: false, sessionManager: { ...ctx.sessionManager, getEntries: () => [] },
		}) };
}

it("registers the transcript renderer for the saved child-check entry type", (t) => {
	const { registerEntryRenderer } = setupExtension(t);
	const registered = registerEntryRenderer.mock.calls.find(({ arguments: [type] }) => type === "pi-cohort:child-check:v1");
	assert.equal(typeof registered?.arguments[1], "function");
});

for (const replacement of ["session", "extension"] as const) it(`drops a pending assessment when the ${replacement} is replaced`, async (t) => {
	const extension = setupExtension(t);
	const { state, ctx, notices, complete, setStatus } = setup(t);
	const { ctx: nextSession } = setup(t);
	writeRun(t, "pending-check", state.currentSessionId, [{ id: "live-child", agent: "worker", backend: "native", status: "running" }]);
	extension.start(ctx);
	const completion = deferred<ReturnType<typeof reply>>();
	complete.mock.mockImplementation(() => completion.promise);
	const pending = extension.commands.get("child-check")!.handler("live-child", ctx as unknown as ExtensionCommandContext);
	assert.equal(complete.mock.callCount(), 1);
	assert.deepEqual(setStatus.mock.calls.map(call => call.arguments), [["child-check", "Checking child activity..."]]);
	let active = extension;
	if (replacement === "session") {
		extension.start(nextSession);
	} else {
		extension.shutdown();
		active = setupExtension(t);
		active.start(ctx);
	}
	completion.resolve(reply());
	await pending;
	assert.equal(extension.appendEntry.mock.callCount(), 0);
	assert.equal(active.appendEntry.mock.callCount(), 0);
	assert.deepEqual(notices, []);
	assert.equal(setStatus.mock.callCount(), 1);
});

it("a child id selects one assessment or answers its question; invalid questions never call the model", async (t) => {
	const { state, check, complete, appendEntry, notices } = setup(t);
	const child = { agent: "worker-2", backend: "native", state: "running" };
	state.foregroundControls.set("group", { runId: "group", mode: "parallel", children: new Map([
		["abcd1234", { ...child, agent: "work\x1b[2Jer\x07\none" }], ["abcd4567", child],
		["ended-child", { ...child, state: "com\x1b[2Jplete\rnow" }],
	]) });
	for (const [args, notice] of [["is it stuck", /question needs a child id/i], ["what is it doing", /question needs a child id/i],
		["is", /too short/i], ["abcd why?", /ambiguous/i]] as const) {
		await check(args);
		const [reason, ...listed] = notices.at(-1)!.split("\n");
		assert.match(reason, notice);
		assert.deepEqual(listed, ["abcd12 worker one", "abcd45 worker-2"]);
	}
	await check("ended-child");
	assert.equal(notices.at(-1), "This child is complete now. The command reports on running children.");
	assert.equal(complete.mock.callCount(), 0);
	await check("abcd1234");
	const assessment = appendEntry.mock.calls[0].arguments[1];
	assert.deepEqual(assessment.children.map((c) => [c.id, c.label]), [["abcd1234", "Progressing"]]);
	complete.mock.mockImplementation(async () => ({ stopReason: "stop", content: [{ type: "text", text: "It is reading the file." }] }));
	await check("abcd4    Which  file?  ");
	const answer = appendEntry.mock.calls[1].arguments[1];
	assert.equal(answer.question, "Which  file?");
	assert.deepEqual(answer.children.map((c) => [c.id, c.text, c.label]), [["abcd4567", "It is reading the file.", undefined]]);
	assert.match(complete.mock.calls[1].arguments[1].messages[0].content, /Which  file\?/);
	complete.mock.mockImplementation(async () => reply("It is reading the file."));
	await check("abcd1234");
	const [unlabeled] = appendEntry.mock.calls.at(-1)!.arguments[1].children;
	assert.equal(unlabeled.label, "Evidence insufficient");
	assert.equal(unlabeled.text, "It is reading the file.");
	assert.ok(unlabeled.notes.includes("The model reply named no assessment label."));

	complete.mock.mockImplementation(async () => reply("\x1b[0m"));
	for (const args of ["abcd1234", "abcd1234 Which file?"]) {
		await t.test(`control-only reply to /child-check ${args}`, async () => {
			await check(args);
			const [{ id, label, text, error }] = appendEntry.mock.calls.at(-1)!.arguments[1].children;
			assert.deepEqual([id, label, text, error], ["abcd1234", undefined, undefined, "The assessment failed: The model returned no text."]);
		});
	}
});

it("reports a label without displayable prose as an error without losing its sibling's assessment", async (t) => {
	const { state, check, complete, appendEntry } = setup(t);
	const child = { agent: "worker", backend: "native", state: "running" };
	state.foregroundControls.set("group", { runId: "group", mode: "parallel", children: new Map([
		["first-child", { ...child }], ["second-child", { ...child }],
	]) });
	const prose = "It is checking the result.\x1b[0m";
	complete.mock.mockImplementation(async () => reply(`Progressing\n${prose}`));
	for (const { name, input } of [
		{ name: "bare label", input: "Progressing" },
		{ name: "terminal reset only", input: "Progressing\n\x1b[0m" },
	]) {
		await t.test(name, async () => {
			complete.mock.mockImplementationOnce(async () => reply(input));
			const entryIndex = appendEntry.mock.callCount();
			await check();
			assert.equal(appendEntry.mock.callCount(), entryIndex + 1);
			assert.deepEqual(appendEntry.mock.calls[entryIndex].arguments[1].children.map(({ id, label, text, error }) => [id, label, text, error]), [
				["first-child", undefined, undefined, "The assessment failed: The model returned a label without an explanation."],
				["second-child", "Progressing", prose, undefined],
			]);
		});
	}
});

it("drops fence delimiters and keeps ordinary list text", async (t) => {
	const { state, check, complete, appendEntry } = setup(t);
	state.foregroundControls.set("group", { runId: "group", mode: "single", children: new Map([["live-child", { agent: "worker", backend: "native", state: "running" }]]) });
	const listLine = `-${" ".repeat(10)}`.repeat(8) + "It is still reading.";
	for (const { name, input, text } of [
		{
			name: "LF-delimited fences and list text",
			input: ["Progressing", "```text", "The tool is open.", "```", "~~~~", "Output is arriving.", "~~~~",
				"> 1. > - ```", "The file is available.", "> 2) ~~~", listLine].join("\n"),
			text: ["The tool is open.", "Output is arriving.", "The file is available.", listLine].join("\n"),
		},
		{ name: "standalone CR before prose and a fence", input: "Progressing\rThe tests are running.\r```", text: "The tests are running." },
	]) {
		await t.test(name, async () => {
			complete.mock.mockImplementation(async () => reply(input));
			await check("live-child");
			const [child] = appendEntry.mock.calls.at(-1)!.arguments[1].children;
			assert.deepEqual([child.label, child.text], ["Progressing", text]);
		});
	}
});

it("completions omit unsafe id prefixes and clean the remaining display fields", async (t) => {
	const { state, check, completions, appendEntry } = setup(t);
	const id = "abcdef-child";
	const child = { agent: "writer\x1b[2J\r2", label: "docs\x07\r\nabcdef reviewer", backend: "native", state: "running" };
	state.foregroundControls.set("group", { runId: "group", mode: "parallel", children: new Map([
		["abcd\x07ef-child", child], [id, child],
	]) });
	const value = "abcdef";
	assert.deepEqual(completions(""), [{ value, label: "abcdef writer 2 - docs abcdef reviewer" }]);
	await check(value);
	assert.equal(appendEntry.mock.calls[0].arguments[1].children[0].id, id);
});

it("uses fresh session status even when a foreign run with the same id is in the first root", async (t) => {
	const { state, check, complete, completions, notices, appendEntry } = setup(t);
	const child = { agent: "writer", label: "docs", backend: "native", status: "running" };
	const { dir, id: runId } = writeRun(t, "session-run", state.currentSessionId, [
		{ ...child, id: "aaaa12-live" }, { ...child, id: "aaaa12-ended", status: "complete" },
	], LEGACY_ASYNC_DIR);
	const shadow = path.join(ASYNC_DIR, runId);
	fs.mkdirSync(shadow, { recursive: true });
	t.after(() => fs.rmSync(shadow, { recursive: true, force: true }));
	fs.writeFileSync(path.join(shadow, "status.json"), JSON.stringify({ runId, sessionId: "another-session", steps: [{ ...child, id: "for000-child" }] }));
	assert.deepEqual(completions("aa"), [{ value: "aaaa12-l", label: "aaaa12-l writer - docs" }]);
	for (const args of ["", "aaaa12-live"]) {
		await check(args);
		assert.deepEqual(appendEntry.mock.calls.at(-1)?.arguments[1].children.map(c => c.id), ["aaaa12-live"]);
	}
	assert.equal(complete.mock.callCount(), 2);
	state.asyncJobs.set(runId, { asyncId: runId, asyncDir: dir, status: "running" });
	updateBackgroundStopInventory(dir, { runId, state: "running", steps: [{ ...child, id: "aaaa12-ended" }] } as AsyncStatus, 0);
	assert.deepEqual(completions(""), [{ value: "aaaa12-l", label: "aaaa12-l writer - docs" }]);
	for (const id of [runId, "for000", "unknown"]) {
		await check(id);
		assert.match(notices.at(-1)!, /no child of this session matches.*\naaaa12-l writer/i);
	}
	await check("aaaa12-ended");
	assert.match(notices.at(-1)!, /complete/i);
	assert.equal(complete.mock.callCount(), 2);
	await check("aaaa12-l");
	assert.equal(complete.mock.callCount(), 3);
});

for (const mode of ["foreground", "background"] as const) for (const available of [false, true]) {
	const backend = available ? "external" : "native";
	it(`checks a ${mode} child before and after selection of ${backend}`, { skip: available && process.platform === "win32" }, async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-routing-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const { ctx, state, pi, check, complete, appendEntry, notices } = setup(t, root);
		const mock = createMockPi();
		mock.install();
		t.after(() => mock.uninstall());
		mock.onCall({ output: "Finished" });
		const detection = { available, version: "fixture", capabilities: [] };
		const name = "child-check-routing";
		const task = "Check routing";
		const assertPending = async (id: string) => {
			await check(id);
			assert.match(notices.at(-1)!, /still being routed.*try again/i);
			assert.equal(complete.mock.callCount(), 0);
			assert.equal(appendEntry.mock.callCount(), 0);
		};
		const assertSelected = (id: string) => {
			if (available) {
				assert.match(notices.at(-1)!, /external backend.*not supported/i);
				assert.equal(complete.mock.callCount(), 0);
				assert.equal(appendEntry.mock.callCount(), 0);
			} else {
				assert.equal(complete.mock.callCount(), 1);
				assert.equal(appendEntry.mock.callCount(), 1);
				const [child] = appendEntry.mock.calls[0].arguments[1].children;
				assert.deepEqual([child.id, child.mode, child.state, child.label], [id, mode, "running", "Progressing"]);
			}
		};

		if (mode === "foreground") {
			const detecting = deferred<void>();
			const selected = deferred<typeof detection>();
			t.after(registerExecutionBackend({ name, protocolVersion: EXECUTION_BACKEND_PROTOCOL_VERSION,
				detect() { detecting.resolve(); return selected.promise; },
				async launch() { throw new Error("Fixture does not launch external owners"); },
				async reattach() { throw new Error("Unexpected reattach"); }, async close() {},
			}));
			ctx.sessionManager.getSessionFile = () => path.join(root, "parent.jsonl");
			const executor = createSubagentExecutor({ captureRuntime: mock.captureRuntime, state: state as SubagentState,
				pi: { events: pi.events, getSessionName: () => undefined }, resolveConfig: () => ({ executionBackend: "auto", control: { enabled: false } }),
				tempArtifactsDir: root, getSubagentSessionRoot: () => root, expandTilde: value => value,
				discoverAgents: () => ({ agents: [makeAgent("scout", { completionGuard: false })] }),
			});
			const run = executor.execute("check-routing", { agent: "scout", task, async: false }, AbortSignal.timeout(10_000), undefined,
				{ ...makeMinimalCtx(root), sessionManager: ctx.sessionManager });
			const checkedBeforeLaunch = deferred<void>();
			const write = fs.writeFileSync;
			let id: string;
			// The input artifact is written after selection and before owner or attempt creation.
			const writer = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
				if (String(args[0]).endsWith("_input.md")) checkedBeforeLaunch.resolve(check(id));
				return write(...args);
			});
			syncBuiltinESMExports();
			try {
				await Promise.race([detecting.promise, run.then(() => assert.fail("Run finished before detection"))]);
				const [[childId, child]] = [...state.foregroundControls.values()][0].children;
				id = childId;
				assert.equal(child.backend, "undecided");
				await assertPending(id);
				selected.resolve(detection);
				await Promise.race([checkedBeforeLaunch.promise, run.then(() => assert.fail("Run finished before the pre-launch check"))]);
				assertSelected(id);
			} finally {
				writer.mock.restore();
				syncBuiltinESMExports();
				selected.resolve(detection);
				await run;
			}
		} else {
			const { dir, id: runId } = writeRun(t, "check-routing", state.currentSessionId, []);
			const config = path.join(root, "run.json");
			fs.writeFileSync(config, JSON.stringify({ id: runId, asyncDir: dir, sessionId: state.currentSessionId, cwd: root,
				resultPath: path.join(root, "result.json"), artifactsDir: root, placeholder: "{previous}", runtime: mock.runtime,
				steps: [{ agent: "scout", task, completionGuard: false }],
			}));
			const preload = path.join(root, "routing#fixture.mjs");
			fs.writeFileSync(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { registerExecutionBackend } from ${JSON.stringify(import.meta.resolve("../../src/execution-backend/registry.ts"))};
registerExecutionBackend({ name: ${JSON.stringify(name)}, protocolVersion: ${EXECUTION_BACKEND_PROTOCOL_VERSION},
  async detect() {
    fs.writeFileSync("detecting", "");
    while (!fs.existsSync("select")) await delay(10);
    return ${JSON.stringify(detection)};
  },
  async launch() { throw new Error("Fixture does not launch external owners"); },
  async reattach() { throw new Error("Unexpected reattach"); }, async close() {},
});
const write = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (String(file).endsWith("_input.md")) {
    write("selected", "");
    const deadline = Date.now() + 10_000;
    const gate = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync("launch")) {
      if (Date.now() >= deadline) throw new Error("Launch was not released");
      Atomics.wait(gate, 0, 0, 10);
    }
  }
  return write(file, ...args);
};
syncBuiltinESMExports();
`);
			const runner = spawn(process.execPath, ["--import", pathToFileURL(preload).href, fileURLToPath(new URL("../../src/runs/background/subagent-runner.ts", import.meta.url)), config],
				{ cwd: root, stdio: ["ignore", "ignore", "pipe"] });
			let stderr = "";
			runner.stderr.on("data", chunk => { stderr += chunk; });
			const exited = once(runner, "exit");
			const waitFor = async (marker: string) => {
				const deadline = Date.now() + 10_000;
				while (!fs.existsSync(path.join(root, marker))) {
					assert.ok(runner.exitCode === null && Date.now() < deadline, `Runner did not reach ${marker}: ${stderr}`);
					await new Promise(resolve => setTimeout(resolve, 10));
				}
			};
			try {
				await waitFor("detecting");
				const { steps }: AsyncStatus = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
				const [step] = steps!;
				assert.equal(step.backend, "undecided");
				await assertPending(step.id!);
				fs.writeFileSync(path.join(root, "select"), "");
				await waitFor("selected");
				await check(step.id!);
				assertSelected(step.id!);
				fs.writeFileSync(path.join(root, "launch"), "");
				const [code] = await exited;
				assert.equal(code, 0, stderr);
			} finally {
				if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
				await exited;
			}
		}
	});
}

it("checking live children leaves their results untouched, even when one assessment fails", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-check-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const { ctx, state, pi, check, appendEntry, complete } = setup(t, root);
	ctx.sessionManager.getSessionFile = () => path.join(root, "parent.jsonl");
	const mock = createMockPi();
	mock.install();
	t.after(() => mock.uninstall());
	for (const task of ["First", "Second"]) mock.onCall({ taskIncludes: task, delay: 1000, output: `${task} result.` });
	const executor = createSubagentExecutor({
		captureRuntime: mock.captureRuntime, state: state as SubagentState,
		pi: { events: pi.events, getSessionName: () => undefined },
		resolveConfig: () => ({ control: { enabled: false } }), tempArtifactsDir: root, getSubagentSessionRoot: () => root,
		expandTilde: value => value, discoverAgents: () => ({ agents: [makeAgent("scout", { completionGuard: false })] }),
	});
	const controller = new AbortController();
	const pending = executor.execute("live-check", { tasks: ["First", "Second"].map(task => ({ agent: "scout", task })), async: false, clarify: false }, controller.signal, undefined,
		{ ...makeMinimalCtx(root), sessionManager: ctx.sessionManager });
	try {
		const deadline = Date.now() + 5000;
		while (mock.callCount() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
		assert.equal(mock.callCount(), 2);
		const [control] = state.foregroundControls.values();
		const [[id, child]] = control.children;
		const interruptChild = t.mock.method(child, "interrupt");
		const interruptRun = t.mock.method(control, "interrupt");
		const requests = t.mock.fn();
		pi.events.on("subagent:slash:request", requests);
		for (const args of ["", id, `${id} Is it working?`]) {
			await check(args);
			assert.equal(child.state, "running");
		}
		assert.equal(appendEntry.mock.callCount(), 3, "all three checks saved results mid-run");
		for (const spy of [interruptChild, interruptRun, requests, pi.sendMessage, pi.sendUserMessage]) assert.equal(spy.mock.callCount(), 0);
		const model = ctx.model;
		ctx.model = undefined;
		const calls = complete.mock.callCount();
		await check();
		assert.equal(complete.mock.callCount(), calls);
		const missing = appendEntry.mock.calls.at(-1)!.arguments[1].children;
		assert.deepEqual(missing.map(c => c.id), [...control.children.keys()]);
		for (const c of missing) {
			assert.equal(c.state, "running");
			assert.match(c.error, /no model is selected/i);
		}
		ctx.model = model;
		complete.mock.mockImplementationOnce(async () => { throw new Error("Provider unavailable."); });
		await check();
		const [failed, succeeded] = appendEntry.mock.calls.at(-1)!.arguments[1].children;
		assert.match(failed.error, /Provider unavailable/);
		assert.equal(succeeded.label, "Progressing");
		assert.equal(complete.mock.callCount(), calls + 2);
		for (const call of complete.mock.calls) assert.equal(call.arguments[0], model);
		const result = await pending;
		assert.deepEqual(result.details.results.map(r => [r.exitCode, r.finalOutput]), [[0, "First result."], [0, "Second result."]]);
	} finally {
		controller.abort();
		await pending;
	}
});

for (const mode of ["foreground", "background"] as const) it(`a live ${mode} check reads progress both during and between tools`, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "printing-child-"));
	t.after(() => removeRunnerRoot(root));
	const { ctx, state, pi, check, appendEntry, complete } = setup(t, root);
	const mock = createMockPi();
	mock.install();
	t.after(() => mock.uninstall());
	const updates = Array.from({ length: 20 }, (_, i) => ({ type: "tool_execution_update", toolCallId: "A", toolName: "bash", partialResult: { content: [{ type: "text", text: `Progress: ${i + 1}` }] } }));
	mock.onCall({ steps: [
		{ jsonl: [{ ...events.toolStart("bash"), toolCallId: "A" }, ...updates] },
		{ delay: 2000, jsonl: [{ ...events.toolEnd("bash"), toolCallId: "A" }, { type: "message_end", message: {
			role: "toolResult", toolCallId: "A", toolName: "bash", isError: false, timestamp: Date.now(),
			content: [{ type: "text", text: "Earlier result line\n".repeat(10) + "Completed: 20" }],
		} }] },
		{ delay: 750, jsonl: [events.assistantMessage("Finished")] },
	] });
	const executor = createSubagentExecutor({ captureRuntime: mock.captureRuntime, state: state as SubagentState,
		pi: { events: pi.events, getSessionName: () => undefined }, resolveConfig: () => ({ control: { enabled: false } }),
		tempArtifactsDir: root, getSubagentSessionRoot: () => root, expandTilde: value => value,
		discoverAgents: () => ({ agents: [makeAgent("scout", { completionGuard: false })] }),
	});
	const controller = new AbortController();
	let published = 0;
	let midRun: Promise<void> | undefined;
	let between: Promise<void> | undefined;
	const result = await executor.execute("printing-child", { agent: "scout", task: "Print progress", async: mode === "background" }, controller.signal, update => {
		const progress = update.details?.progress?.[0];
		if (progress?.inFlightOutput) published++;
		if (!midRun && progress?.inFlightOutput?.lines.includes("Progress: 20")) midRun = check();
		if (!between && progress?.recentOutput.includes("Completed: 20")) between = check();
	}, { ...makeMinimalCtx(root), sessionManager: ctx.sessionManager });
	if (mode === "foreground") {
		await Promise.all([midRun, between]);
		assert.equal(result.details.results[0].exitCode, 0);
		assert.ok(published > 0 && published < updates.length, `published ${published} partial results`);
	} else {
		const id = result.details.asyncId;
		assert.ok(id, result.content[0]?.text);
		const dir = path.join(ASYNC_DIR, id);
		const end = path.join(RESULTS_DIR, `${id}.json`);
		const deadline = Date.now() + 20000;
		while (!fs.existsSync(end) && Date.now() < deadline) {
			const status: AsyncStatus = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
			const step = status.steps![0];
			if (!midRun && step.currentTool && fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").includes("Progress: 20")) await (midRun = check());
			if (!between && step.recentOutput?.includes("Completed: 20")) await (between = check());
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(JSON.parse(fs.readFileSync(end, "utf8")).results[0].output, "Finished");
	}
	assert.equal(appendEntry.mock.callCount(), 2);
	for (const [i, active] of [true, false].entries()) {
		const child = appendEntry.mock.calls[i].arguments[1].children[0];
		assert.equal(child.mode, mode);
		assert.match(child.task, /Print progress/);
		const line = active ? "Progress: 20" : "Completed: 20";
		assert.deepEqual((active ? child.output : child.recentOutput).filter((value: string) => value === line), [line]);
		const prompt = complete.mock.calls[i].arguments[1].messages[0].content;
		for (const fact of [child.id, child.agent, child.task, line, ...child.recentTools]) assert.ok(prompt.includes(fact), fact);
		assert.match(prompt, active ? /Its bash call had run for/ : /No tool call was in flight/);
		assert.equal(/earlier recent activity was cut/i.test(prompt), !active);
		assert.equal(/earlier recent activity was cut/i.test(child.notes.join(" ")), !active);
		if (!active) assert.match(child.recentTools.join("\n"), /bash/);
	}
});

it("a foreground fallback exposes no previous call before its first event", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "fallback-check-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const { ctx, state, pi, check, appendEntry, complete } = setup(t, root);
	ctx.sessionManager.getSessionFile = () => path.join(root, "parent.jsonl");
	const mock = createMockPi();
	mock.install();
	t.after(() => mock.uninstall());
	mock.onCall({ jsonl: [
		{ ...events.toolStart("bash"), toolCallId: "A" },
		{ type: "tool_execution_update", toolCallId: "A", toolName: "bash", partialResult: { content: [{ type: "text", text: "Previous attempt output" }] } },
	], stderr: "rate limit exceeded", exitCode: 1 });
	mock.onCall({ delay: 1000, output: "Fallback result." });
	const executor = createSubagentExecutor({ captureRuntime: mock.captureRuntime, state: state as SubagentState,
		pi: { events: pi.events, getSessionName: () => undefined }, resolveConfig: () => ({ control: { enabled: false } }),
		tempArtifactsDir: root, getSubagentSessionRoot: () => root, expandTilde: value => value,
		discoverAgents: () => ({ agents: [makeAgent("scout", { completionGuard: false, model: "mock/first", fallbackModels: ["mock/fallback"] })] }),
	});
	let failedOutput: string[] | undefined;
	const run = executor.execute("fallback-check", { agent: "scout", task: "Print once", async: false }, AbortSignal.timeout(10_000), update => {
		const progress = update.details?.progress?.[0];
		if (progress?.status === "failed") failedOutput = progress.inFlightOutput?.lines;
	}, { ...makeMinimalCtx(root), sessionManager: ctx.sessionManager });
	try {
		const deadline = Date.now() + 5000;
		while (mock.callCount() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
		assert.equal(mock.callCount(), 2);
		assert.deepEqual(failedOutput, ["Previous attempt output"]);
		await check();
		assert.equal(appendEntry.mock.callCount(), 1);
		const [child] = appendEntry.mock.calls[0].arguments[1].children;
		assert.deepEqual([child.tool, child.toolRunningMs, child.output], [undefined, undefined, []]);
		assert.doesNotMatch(complete.mock.calls[0].arguments[1].messages[0].content, /Previous attempt output|Fallback result\./);
		const result = await run;
		assert.deepEqual(result.details.results[0].modelAttempts?.map(attempt => attempt.success), [false, true]);
	} finally {
		await run;
	}
});

it("saves an error at the assessment deadline without waiting for a stalled provider", async (t) => {
	const { state, check, complete, appendEntry } = setup(t);
	state.foregroundControls.set("group", { runId: "group", mode: "single", children: new Map([["slow-child", { agent: "worker", backend: "native", state: "running" }]]) });
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 60_000);
		return deadline.signal;
	});
	complete.mock.mockImplementation(() => new Promise(() => {}));
	const pending = check("slow-child Is it reading?");
	assert.equal(complete.mock.calls[0].arguments[2].signal, deadline.signal);
	deadline.abort();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(appendEntry.mock.callCount(), 1, "save the error as soon as the deadline passes");
	await pending;
	const data = appendEntry.mock.calls[0].arguments[1];
	assert.equal(data.question, "Is it reading?");
	assert.match(data.children[0].error, /60 seconds/);
});

it("keeps the check status visible until both overlapping checks finish", async (t) => {
	const { state, check, complete, appendEntry, setStatus } = setup(t);
	state.foregroundControls.set("group", { runId: "group", mode: "single", children: new Map([["live-child", { agent: "worker", backend: "native", state: "running" }]]) });
	const first = deferred<ReturnType<typeof reply>>();
	const second = deferred<ReturnType<typeof reply>>();
	complete.mock.mockImplementationOnce(() => first.promise, 0);
	complete.mock.mockImplementationOnce(() => second.promise, 1);
	const earlier = check("live-child First question?");
	const later = check("live-child Second question?");
	const statuses = () => setStatus.mock.calls.map(call => call.arguments);
	assert.equal(complete.mock.callCount(), 2);
	assert.deepEqual(statuses().at(-1), ["child-check", "Checking child activity..."]);
	second.resolve(reply("Second answer."));
	await later;
	assert.deepEqual(statuses().at(-1), ["child-check", "Checking child activity..."]);
	first.resolve(reply("First answer."));
	await earlier;
	assert.deepEqual(statuses().filter(([, value]) => value === undefined), [["child-check", undefined]]);
	assert.deepEqual(appendEntry.mock.calls.map(call => call.arguments[1].children[0].text), ["Second answer.", "First answer."]);
});

it("reports end states after the model returns, including removed foreground controls", async (t) => {
	const { state, check, complete, appendEntry } = setup(t);
	const finished = { agent: "worker", backend: "native", state: "running" };
	state.foregroundControls.set("group", { runId: "group", mode: "parallel", children: new Map([["known-child", finished], ["unknown-child", { ...finished }]]) });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ending-child-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	state.asyncJobs.set("job", { asyncId: "job", asyncDir: dir });
	const writeStep = (status: string) => fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ sessionId: state.currentSessionId, steps: [{ id: "background-child", agent: "worker", backend: "native", status }] }));
	writeStep("running");
	complete.mock.mockImplementation(async () => {
		await Promise.resolve();
		finished.state = "completed";
		state.foregroundControls.clear();
		writeStep("failed");
		return { content: [{ type: "text", text: "Progressing\nIt is working." }], stopReason: "stop" };
	});
	await check();
	const [known, unknown, background] = appendEntry.mock.calls[0].arguments[1].children;
	for (const [child, endState] of [[known, /completed/], [unknown, /unknown/], [background, /failed/]] as const) {
		const note = child.notes.find((line: string) => line.includes("ended during the check"));
		assert.match(note, endState);
		assert.match(note, /earlier snapshot/);
		assert.equal(child.state, "running");
	}
});

for (const mode of ["foreground", "background", "both"]) {
	it(`bare /child-check assesses each running native child: ${mode}`, async (t) => {
		const { state, check, complete, appendEntry, notices } = setup(t);
		const children = new Map();
		if (mode !== "background") children.set("ffff00-child", { agent: "scout", backend: "native", state: "running" });
		children.set("external-child", { agent: "external", backend: "external", state: "running" });
		children.set("undecided-child", { agent: "routing", state: "running" });
		state.foregroundControls.set("fg", { runId: "fg", mode: "single", children,
			nestedRoute: { rootRunId: "fg", eventSink: "nested-events" },
			nestedChildren: [{ id: "nested-run", steps: [{ id: "nested-child", agent: "nested", status: "running" }] }],
		});
		const asyncDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-"));
		t.after(() => fs.rmSync(asyncDir, { recursive: true, force: true }));
		state.asyncJobs.set("bg", { asyncId: "bg", asyncDir, status: "running" });
		const steps = [{ id: "ended-child", agent: "done", backend: "native", status: "complete" }];
		if (mode !== "foreground") steps.push({ id: "bbbb00-child", agent: "writer", backend: "native", status: "running" });
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "bg", sessionId: state.currentSessionId, steps }));
		await check();
		assert.equal(appendEntry.mock.callCount(), 1);
		const [type, data] = appendEntry.mock.calls[0].arguments;
		assert.equal(type, "pi-cohort:child-check:v1");
		assert.deepEqual(data.children.map(({ id, agent, mode, label, text }) => [id, agent, mode, label, text]), [
			...(mode !== "background" ? [["ffff00-child", "scout", "foreground", "Progressing", "It is checking the result."]] : []),
			...(mode !== "foreground" ? [["bbbb00-child", "writer", "background", "Progressing", "It is checking the result."]] : []),
		]);
		if (mode === "both") {
			await check("nested-child");
			assert.match(notices.at(-1)!, /nested children are not supported/i);
			assert.equal(appendEntry.mock.callCount(), 1);
		}
		assert.equal(complete.mock.callCount(), data.children.length);
	});
}
