import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { listCheckTargets, isInspectable, noteChildEnd, snapshotBackgroundChild, snapshotForegroundChild } from "../../src/runs/shared/child-snapshot.ts";
import { appendRecentOutput } from "../../src/runs/shared/recent-output.ts";
import { OpenToolCalls } from "../../src/runs/shared/open-tool-calls.ts";
import type { SubagentState } from "../../src/shared/types.ts";
import { formatChildObservations } from "../../src/shared/formatters.ts";

const partial = (text: string) => ({ content: [{ type: "text", text }] });
const taskEvent = (index: number, text: string) => ({ type: "message_end", subagentStepIndex: index, message: { role: "user", ...partial(text) } });

function writeEvents(dir: string, events: object[]) {
	fs.writeFileSync(path.join(dir, "events.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n");
}

it("selects one open call's timing and latest output even when another call starts or ends", () => {
	for (const name of ["bash", "custom"]) {
		const calls = new OpenToolCalls();
		calls.start("A", name, {}, 100);
		calls.start("B", "read", {}, 200);
		assert.equal(calls.selected()?.id, "B");
		calls.update("A", partial("earlier"));
		calls.update("A", partial("x".repeat(8001)));
		assert.equal(calls.end("B")?.name, "read");
		const call = calls.selected()!;
		assert.deepEqual([call.id, call.name, call.startedAt], ["A", name, 100]);
		const child = snapshotForegroundChild({ id: "abcdefg", agent: "worker", mode: "foreground", state: "running",
			progress: { id: "abcdefg", index: 0, agent: "worker", status: "running", task: "Test", recentTools: [], recentOutput: [], toolCount: 2, tokens: 0, durationMs: 220,
				currentTool: call.name, currentToolStartedAt: call.startedAt, lastActivityAt: 300, inFlightOutput: call.output } }, 320, "abcdef");
		assert.deepEqual([child.tool, child.toolRunningMs, child.idleMs, child.output], [name, 220, 20, ["x".repeat(8000)]]);
		assert.match(child.notes.join(" "), /earlier output was cut/i);
		assert.equal(/latest partial result/i.test(child.notes.join(" ")), name !== "bash");
		calls.end("A");
		assert.equal(calls.selected(), undefined);
	}
});

it("reports cuts to in-flight bash output in both modes", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-snapshot-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const child = { id: "abcdefg", agent: "worker", state: "running" } as const;
	const step = { id: child.id, agent: child.agent, status: child.state, task: "Test", currentTool: "bash", currentToolCallId: "A" };
	const records = Array.from({ length: 60 }, (_, i) => String(i));
	for (const { name, result, output } of [
		{ name: "producer truncation with a short tail", result: { ...partial("done"), details: { truncation: { truncated: true } } }, output: ["done"] },
		{ name: "60 records with standalone carriage returns", result: partial(records.join("\r")), output: records.slice(-50) },
	]) {
		await t.test(name, () => {
			const calls = new OpenToolCalls();
			calls.start("A", "bash", {}, 100);
			calls.update("A", result);
			const foreground = snapshotForegroundChild({ ...child, mode: "foreground", progress: {
				...step, index: 0, recentTools: [], recentOutput: [], toolCount: 1, tokens: 0, durationMs: 200,
				inFlightOutput: calls.selected()?.output,
			} }, 300, "abcdef");
			fs.writeFileSync(path.join(dir, "events.jsonl"), JSON.stringify({
				type: "tool_execution_update", subagentStepIndex: 0, toolCallId: "A", partialResult: result,
			}) + "\n");
			const background = snapshotBackgroundChild({ ...child, mode: "background", progress: step, log: { dir, index: 0, sessionId: "parent" } }, 300, "abcdef");
			const expected = { output, notes: ["Earlier output was cut."] };
			assert.deepEqual(Object.fromEntries([foreground, background].map(({ mode, output, notes }) => [mode, { output, notes }])), {
				foreground: expected, background: expected,
			});
		});
	}
});

it("cuts a completed result to its last ten lines across CR, CRLF and LF boundaries", () => {
	const progress = { recentOutput: [] as string[], recentHistoryCut: false };
	appendRecentOutput(progress, "0\r1\r2\r3\r4\r5\r6\r7\r8\r\n9\n10");
	assert.deepEqual(progress, {
		recentOutput: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"],
		recentHistoryCut: true,
	});
});

it("reports when several short results overflow the completed activity history", () => {
	const progress = { recentOutput: [] as string[], recentHistoryCut: false };
	for (let i = 0; i < 50; i++) appendRecentOutput(progress, String(i));
	assert.equal(progress.recentHistoryCut, false);
	appendRecentOutput(progress, "50");
	assert.equal(progress.recentHistoryCut, true);
	assert.equal(progress.recentOutput[0], "1");
	assert.equal(progress.recentOutput.length, 50);
});

it("reads the selected step and call from status and the tail even when its start is outside the window", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-snapshot-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const state = { currentSessionId: "parent", asyncJobs: new Map([["job", { asyncId: "job", asyncDir: dir }]]), foregroundControls: new Map(), retainedNestedRoutes: new Map() } as SubagentState;
	const step = { id: "abcdefg", agent: "worker", backend: "native", status: "running", currentTool: "bash", currentToolCallId: "A", currentToolStartedAt: 100, lastActivityAt: 300 };
	fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ runId: "job", sessionId: "parent", steps: [{}, step] }));
	const update = (index: number, id: string, text: string) => ({ type: "tool_execution_update", subagentStepIndex: index, toolCallId: id, partialResult: partial(text) });
	writeEvents(dir, [taskEvent(0, "Other task"), taskEvent(1, "First assigned task"), taskEvent(1, "Later message"), { type: "tool_execution_start", subagentStepIndex: 1, toolCallId: "A" }, { text: "x".repeat(600000) }, update(1, "A", "earlier"), update(1, "A", "one\ntwo"), update(1, "ended", "wrong call"), update(0, "A", "wrong step")]);
	const [target] = listCheckTargets(state).filter(isInspectable);
	assert(target.mode === "background");
	const child = snapshotBackgroundChild(target, 320, "abcdef");
	assert.equal(child.task, "First assigned task");
	fs.unlinkSync(path.join(dir, "events.jsonl"));
	fs.unlinkSync(path.join(dir, "status.json"));
	const missing = snapshotBackgroundChild(target, 320, "abcdef");
	noteChildEnd(target, missing.notes);
	for (const reason of [/status file could not be read/i, /event log could not be read/i, /assigned task was not recorded/i, /no update for the in-flight call/i]) assert.match(missing.notes.join(" "), reason);
	const noProgress = snapshotForegroundChild({ ...target, mode: "foreground", progress: undefined, log: undefined }, 320, "abcdef");
	assert.deepEqual(noProgress.notes, ["Progress has not been recorded yet."]);
	const observations = formatChildObservations(noProgress, 320);
	assert.match(observations, /The current tool was not recorded\./);
	assert.doesNotMatch(observations, /No tool call was in flight/);
	assert.deepEqual([child.agent, child.state, child.mode, child.tool, child.toolRunningMs, child.idleMs, child.output], ["worker", "running", "background", "bash", 220, 20, ["one", "two"]]);
});

it("only shows in-flight tool output from the current background attempt", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-snapshot-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const step = { id: "abcdefg", agent: "worker", status: "running", task: "Test", currentTool: "bash", currentToolCallId: "A", currentToolStartedAt: 300 } as const;
	const target = { id: step.id, agent: step.agent, mode: "background", state: step.status, progress: step, log: { dir, index: 0, sessionId: "parent" } } as const;
	const childEvent = (observedAt: number, event: object) => ({ ...event, subagentSource: "child", subagentRunId: "job", subagentStepIndex: 0, subagentAgent: step.agent, observedAt });
	const session = (id: string, observedAt: number) => childEvent(observedAt, { type: "session", version: 3, id, timestamp: new Date(observedAt).toISOString(), cwd: dir });
	const call = (command: string) => ({ toolCallId: "A", toolName: "bash", args: { command } });
	const first = call("echo old");
	const retry = call("echo new");
	// The retry reuses a call ID, so the first attempt's update still matches the step and call.
	writeEvents(dir, [
		session("first-session", 90),
		childEvent(100, { type: "tool_execution_start", ...first }),
		childEvent(110, { type: "tool_execution_update", ...first, partialResult: partial("old") }),
		childEvent(120, { type: "subagent.child.stderr", line: "rate limit exceeded" }),
		session("retry-session", 290),
		childEvent(300, { type: "tool_execution_start", ...retry }),
	]);
	const beforeUpdate = snapshotBackgroundChild(target, 320, "abcdef");
	assert.deepEqual([beforeUpdate.tool, beforeUpdate.toolRunningMs, beforeUpdate.output], ["bash", 20, []]);

	fs.appendFileSync(path.join(dir, "events.jsonl"), JSON.stringify(childEvent(330, {
		type: "tool_execution_update", ...retry, partialResult: partial("new"),
	})) + "\n");
	const child = snapshotBackgroundChild(target, 350, "abcdef");
	assert.deepEqual([child.tool, child.toolRunningMs, child.output], ["bash", 50, ["new"]]);
});

it("snapshots the qualifying later chain step and uses its saved task beyond the head window", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "child-snapshot-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const state = { currentSessionId: "parent", asyncJobs: new Map([["job", { asyncId: "job", asyncDir: dir }]]), foregroundControls: new Map(), retainedNestedRoutes: new Map() } as SubagentState;
	const firstStep = { id: "1234567", agent: "scout", status: "completed", backend: "native" };
	const step = { id: "abcdefg", agent: "worker", status: "running", currentTool: "bash", currentToolStartedAt: 100 };
	const writeStep = (fields: object) => fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
		runId: "job", sessionId: "parent", steps: [firstStep, { ...step, ...fields }],
	}));
	writeEvents(dir, [
		{ type: "subagent.child.stdout", subagentStepIndex: 0, line: "x".repeat(256 * 1024) },
		taskEvent(1, "Logged task"),
	]);
	writeStep({ backend: "native", task: "Native task" });
	const [target] = listCheckTargets(state).filter(isInspectable);
	assert(target.mode === "background");
	writeStep({ backend: "external", task: "External task", currentTool: "read", currentToolStartedAt: 300 });
	const child = snapshotBackgroundChild(target, 320, "abcdef");
	assert.deepEqual([child.task, child.tool, child.toolRunningMs], ["Native task", "bash", 220]);
});
