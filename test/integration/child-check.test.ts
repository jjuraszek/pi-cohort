import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagentExtension from "../../src/extension/index.ts";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/pi-args.ts";
import { updateBackgroundStopInventory } from "../../src/runs/background/run-id-resolver.ts";
import { ASYNC_DIR, RESULTS_DIR, type AsyncStatus, type SubagentState } from "../../src/shared/types.ts";
import { registerSlashCommands } from "../../src/slash/slash-commands.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { createEventBus, createMockPi, events, makeAgent, makeMinimalCtx, makeParentSessionCtx } from "../support/helpers.ts";

function setup(t: TestContext, cwd = process.cwd()) {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const appendEntry = t.mock.fn();
	const pi = {
		registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
		appendEntry, events: createEventBus(), sendMessage: t.mock.fn(), sendUserMessage: t.mock.fn(),
	};
	const session = makeParentSessionCtx(cwd, "test", "current");
	const state = {
		baseCwd: session.cwd, currentSessionId: session.sessionManager.getSessionId(),
		foregroundControls: new Map(), asyncJobs: new Map(), retainedNestedRoutes: new Map(),
		grandTotal: { mainCost: 0, syncCostByRun: new Map(), asyncCostByJob: new Map(), externalCostBySource: new Map() },
	};
	registerSlashCommands(pi as ExtensionAPI, state as SubagentState);
	const check = commands.get("child-check");
	assert.ok(check, "register /child-check");
	const notices: string[] = [];
	const complete = t.mock.fn(async () => ({ content: [{ type: "text", text: "Progressing\nIt is checking the result." }], stopReason: "stop" }));
	const ctx = {
		...session, hasUI: true,
		ui: { notify: (message: string) => notices.push(message), setStatus() {} },
		modelRegistry: { ...session.modelRegistry, complete },
	};
	return { state, ctx, pi, notices, complete, appendEntry, completions: (prefix: string) => check.getArgumentCompletions?.(prefix), check: (args = "") => check.handler(args, ctx as Parameters<typeof check.handler>[1]) };
}

it("bare /child-check notifies without calling the model or saving a card in an empty session", async (t) => {
	const { check, notices, complete, appendEntry } = setup(t);
	await check();
	assert.equal(notices.length, 1);
	assert.match(notices[0], /no inspectable .*child.*running/i);
	assert.equal(complete.mock.callCount(), 0);
	assert.equal(appendEntry.mock.callCount(), 0);
});

it("registers the transcript renderer for the saved child-check entry type", (t) => {
	const registerEntryRenderer = t.mock.fn();
	const callbacks = new Map<string, () => void>();
	const previous = process.env[SUBAGENT_CHILD_ENV];
	delete process.env[SUBAGENT_CHILD_ENV];
	try {
		registerSubagentExtension({ registerEntryRenderer, events: createEventBus(), on: (name, fn) => callbacks.set(name, fn),
			registerTool() {}, registerMessageRenderer() {}, registerCommand() {}, registerShortcut() {} } as unknown as ExtensionAPI);
		const registered = registerEntryRenderer.mock.calls.find(({ arguments: [type] }) => type === "pi-cohort:child-check:v1");
		assert.equal(typeof registered?.arguments[1], "function");
	} finally {
		callbacks.get("session_shutdown")?.();
		if (previous !== undefined) process.env[SUBAGENT_CHILD_ENV] = previous;
	}
});

it("a child id selects one assessment or answers its question; invalid questions never call the model", async (t) => {
	const { state, check, complete, appendEntry, notices } = setup(t);
	const child = { agent: "worker", backend: "native", state: "running" };
	state.foregroundControls.set("group", { runId: "group", mode: "parallel", children: new Map([["abcd1234", child], ["abcd4567", child]]) });
	for (const [args, notice] of [["is it stuck", /question needs a child id/i], ["what is it doing", /question needs a child id/i],
		["is", /too short/i], ["abcd why?", /ambiguous/i]] as const) {
		await check(args);
		assert.match(notices.at(-1)!, notice);
		if (args.includes(" ")) assert.match(notices.at(-1)!, /abcd12 worker/);
	}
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
});

it("completion and id resolution use fresh status from this session, even before a reopened session tracks its jobs", async (t) => {
	const { state, check, complete, completions, notices } = setup(t);
	const writeRun = (id: string, sessionId: string, steps: unknown[]) => {
		const dir = path.join(ASYNC_DIR, id);
		fs.mkdirSync(dir, { recursive: true });
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ runId: id, sessionId, state: "running", steps }));
		return dir;
	};
	const child = { agent: "writer", label: "docs", backend: "native", status: "running" };
	const dir = writeRun("session-run", state.currentSessionId, [{ ...child, id: "aaaa12-live" }, { ...child, id: "aaaa12-ended", status: "complete" }]);
	writeRun("foreign-run", "another-session", [{ ...child, id: "for000-child" }]);
	assert.deepEqual(completions("aa"), [{ value: "aaaa12-l", label: "aaaa12-l writer - docs" }]);
	state.asyncJobs.set("session-run", { asyncId: "session-run", asyncDir: dir, status: "running" });
	updateBackgroundStopInventory(dir, { runId: "session-run", state: "running", steps: [{ ...child, id: "aaaa12-ended" }] } as AsyncStatus, 0);
	assert.deepEqual(completions(""), [{ value: "aaaa12-l", label: "aaaa12-l writer - docs" }]);
	for (const id of ["session-run", "for000", "unknown"]) {
		await check(id);
		assert.match(notices.at(-1)!, /no child of this session matches.*\naaaa12-l writer/i);
	}
	await check("aaaa12-ended");
	assert.match(notices.at(-1)!, /complete/i);
	assert.equal(complete.mock.callCount(), 0);
	await check("aaaa12-l");
	assert.equal(complete.mock.callCount(), 1);
});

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
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const { ctx, state, pi, check, appendEntry, complete } = setup(t, root);
	const mock = createMockPi();
	mock.install();
	t.after(() => mock.uninstall());
	const updates = Array.from({ length: 20 }, (_, i) => ({ type: "tool_execution_update", toolCallId: "A", toolName: "bash", partialResult: { content: [{ type: "text", text: `Progress: ${i + 1}` }] } }));
	mock.onCall({ steps: [
		{ jsonl: [{ ...events.toolStart("bash"), toolCallId: "A" }, ...updates] },
		{ delay: 2000, jsonl: [{ ...events.toolEnd("bash"), toolCallId: "A" }, events.toolResult("bash", "Earlier result line\n".repeat(10) + "Progress: 20")] },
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
		if (!between && progress?.recentOutput.includes("Progress: 20")) between = check();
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
			if (!between && step.recentOutput?.includes("Progress: 20")) await (between = check());
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(JSON.parse(fs.readFileSync(end, "utf8")).results[0].output, "Finished");
	}
	assert.equal(appendEntry.mock.callCount(), 2);
	for (const [i, active] of [true, false].entries()) {
		const child = appendEntry.mock.calls[i].arguments[1].children[0];
		assert.equal(child.mode, mode);
		assert.match(child.task, /Print progress/);
		assert.deepEqual(active ? child.output : child.recentOutput.slice(-1), ["Progress: 20"]);
		const prompt = complete.mock.calls[i].arguments[1].messages[0].content;
		for (const fact of [child.id, child.agent, child.task, "Progress: 20", ...child.recentTools]) assert.ok(prompt.includes(fact), fact);
		assert.match(prompt, active ? /Its bash call had run for/ : /No tool call was in flight/);
		assert.equal(/earlier recent activity was cut/i.test(prompt), !active);
		assert.equal(/earlier recent activity was cut/i.test(child.notes.join(" ")), !active);
		if (!active) assert.match(child.recentTools.join("\n"), /bash/);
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
			for (const [id, notice] of [["nested-child", /nested children are not supported/i], ["external-child", /external backend.*not supported/i], ["undecided-child", /still being routed.*try again/i]] as const) {
				await check(id);
				assert.match(notices.at(-1)!, notice);
			}
			assert.equal(appendEntry.mock.callCount(), 1);
		}
		assert.equal(complete.mock.callCount(), data.children.length);
	});
}
