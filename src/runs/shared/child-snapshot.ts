import fs from "node:fs";
import path from "node:path";
import { ASYNC_DIR, LEGACY_ASYNC_DIR, type AgentProgress, type AsyncStatus, type ChildBackend, type SubagentState } from "../../shared/types.ts";
import { winningAsyncRunEntries } from "../background/async-resume.ts";
import { retainedOutput } from "./open-tool-calls.ts";
import { listStopTargets } from "../background/run-id-resolver.ts";

export interface CheckTarget {
	id: string;
	agent: string;
	label?: string;
	state: string;
	mode: "foreground" | "background" | "nested";
	backend?: ChildBackend;
	log?: { dir: string; index: number };
	progress?: AgentProgress | NonNullable<AsyncStatus["steps"]>[number];
}

export function listCheckTargets(state: SubagentState): CheckTarget[] {
	const targets = new Map<string, CheckTarget>();
	for (const target of listStopTargets({ state, sessionOnly: true })) {
		if (target.kind !== "child") continue;
		const child = state.foregroundControls.get(target.runId)?.children.get(target.id);
		if (!child && target.owner.kind === "async" && state.asyncJobs.has(target.runId)) continue;
		targets.set(target.id, { id: target.id, agent: target.name, label: target.label, state: target.state,
			mode: child ? "foreground" : "nested", backend: child?.backend, progress: child?.progress });
	}
	const dirs = new Set([...state.asyncJobs.values()].map((job) => job.asyncDir));
	for (const { asyncDir } of winningAsyncRunEntries([ASYNC_DIR, LEGACY_ASYNC_DIR])) dirs.add(asyncDir);
	for (const dir of dirs) {
		let status: AsyncStatus;
		try { status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")); } catch { continue; }
		if (!state.currentSessionId || status?.sessionId !== state.currentSessionId || !Array.isArray(status.steps)) continue;
		for (const [index, step] of status.steps.entries()) {
			if (!step?.id) continue;
			targets.set(step.id, { id: step.id, agent: step.agent, label: step.label, state: step.status,
				mode: "background", backend: step.backend, progress: step, log: { dir, index } });
		}
	}
	return [...targets.values()];
}

type DirectTarget = CheckTarget & { mode: "foreground" | "background" };

export function isInspectable(target: CheckTarget): target is DirectTarget {
	return target.mode !== "nested" && target.backend === "native" && target.state === "running";
}

function readToolOutput(log: NonNullable<CheckTarget["log"]>, tool: string, callId: string, notes: string[]) {
	let fd: number | undefined;
	try {
		fd = fs.openSync(path.join(log.dir, "events.jsonl"), "r");
		const size = fs.fstatSync(fd).size;
		const offset = Math.max(0, size - 512 * 1024);
		const bytes = Buffer.alloc(size - offset);
		const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
		const lines = bytes.toString("utf8", 0, count).split("\n");
		// The window can start in a UTF-8 character or an incomplete JSON record.
		for (let i = lines.length - 1; i >= 0; i--) {
			let event;
			try { event = JSON.parse(lines[i]); } catch { continue; }
			if (event?.subagentStepIndex !== log.index || event.toolCallId !== callId) continue;
			if (event.type === "tool_execution_start") break;
			if (event.type === "tool_execution_update") return retainedOutput(tool, event.partialResult);
		}
		notes.push("No update for the in-flight call was found in the event log window.");
	} catch {
		notes.push("The event log could not be read.");
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

export function snapshotChild({ id, agent, mode, state, progress, log }: DirectTarget, checkedAt: number, idPrefix: string) {
	const notes: string[] = [];
	if (!progress) notes.push("Progress has not been recorded yet.");
	const output = log && progress?.currentTool && progress.currentToolCallId
		? readToolOutput(log, progress.currentTool, progress.currentToolCallId, notes)
		: progress && "inFlightOutput" in progress ? progress.inFlightOutput : undefined;
	if (output?.cut) notes.push("Earlier output was cut.");
	if (output?.partial) notes.push("This is the tool's latest partial result and may not be everything the call has printed.");
	return { id, idPrefix, agent, mode, state, task: progress && "task" in progress ? progress.task : undefined,
		tool: progress?.currentTool, toolRunningMs: progress?.currentToolStartedAt === undefined ? undefined : checkedAt - progress.currentToolStartedAt,
		idleMs: progress?.lastActivityAt === undefined ? undefined : checkedAt - progress.lastActivityAt,
		recentTools: progress?.recentTools?.map(({ tool, args }) => `${tool} ${args}`) ?? [], recentOutput: [...progress?.recentOutput ?? []],
		output: output?.lines ?? [], notes };
}
