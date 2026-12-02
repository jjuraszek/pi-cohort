import fs from "node:fs";
import path from "node:path";
import { ASYNC_DIR, LEGACY_ASYNC_DIR, type AgentProgress, type AsyncStatus, type ChildBackend, type SubagentState } from "../../shared/types.ts";
import { extractTextFromContent } from "../../shared/utils.ts";
import { CHILD_PROGRESS_NOT_RECORDED } from "../../shared/formatters.ts";
import { retainedOutput } from "./open-tool-calls.ts";
import { listStopTargets } from "../background/run-id-resolver.ts";

export interface CheckTarget {
	id: string;
	agent: string;
	label?: string;
	state: string;
	mode: "foreground" | "background" | "nested";
	backend?: ChildBackend;
	log?: { dir: string; index: number; sessionId: string };
	foregroundState?: () => string | undefined;
	progress?: AgentProgress | NonNullable<AsyncStatus["steps"]>[number];
}

export interface ChildSnapshot {
	id: string;
	idPrefix: string;
	agent: string;
	mode: "foreground" | "background";
	state: string;
	task: string | undefined;
	tool: string | undefined;
	toolRunningMs: number | undefined;
	idleMs: number | undefined;
	recentTools: string[];
	recentOutput: string[];
	output: string[];
	notes: string[];
}

function readStatus(dir: string): AsyncStatus | undefined {
	try { return JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8")); } catch { return undefined; }
}

export function listCheckTargets(state: SubagentState): CheckTarget[] {
	const targets = new Map<string, CheckTarget>();
	for (const target of listStopTargets({ state, sessionOnly: true })) {
		if (target.kind !== "child") continue;
		const child = state.foregroundControls.get(target.runId)?.children.get(target.id);
		if (!child && target.owner.kind === "async" && state.asyncJobs.has(target.runId)) continue;
		targets.set(target.id, { id: target.id, agent: target.name, label: target.label, state: target.state,
			mode: child ? "foreground" : "nested", backend: child?.backend, progress: child?.progress,
			foregroundState: child && (() => {
				if (child.state === "running" && state.foregroundControls.get(target.runId)?.children.get(target.id) !== child) return undefined;
				return child.state;
			}) });
	}
	const dirs = new Set([...state.asyncJobs.values()].map((job) => path.resolve(job.asyncDir)));
	for (const root of [ASYNC_DIR, LEGACY_ASYNC_DIR]) {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) if (entry.isDirectory()) dirs.add(path.resolve(root, entry.name));
	}
	for (const dir of dirs) {
		const status = readStatus(dir);
		if (!state.currentSessionId || status?.sessionId !== state.currentSessionId || !Array.isArray(status.steps)) continue;
		for (const [index, step] of status.steps.entries()) {
			// Fresh steps override stop targets, but a later directory cannot replace a step already selected.
			if (!step?.id || targets.get(step.id)?.mode === "background") continue;
			targets.set(step.id, { id: step.id, agent: step.agent, label: step.label, state: step.status,
				mode: "background", backend: step.backend, progress: step, log: { dir, index, sessionId: status.sessionId } });
		}
	}
	return [...targets.values()];
}

type ForegroundTarget = CheckTarget & { mode: "foreground" };
type BackgroundTarget = CheckTarget & { mode: "background" };
type DirectTarget = ForegroundTarget | BackgroundTarget;

export function isInspectable(target: CheckTarget): target is DirectTarget {
	return target.mode !== "nested" && target.backend === "native" && target.state === "running";
}

function readEventWindow(dir: string, window: "head" | "tail", notes: string[]) {
	let fd: number | undefined;
	try {
		fd = fs.openSync(path.join(dir, "events.jsonl"), "r");
		const size = fs.fstatSync(fd).size;
		const offset = window === "head" ? 0 : Math.max(0, size - 512 * 1024);
		const bytes = Buffer.alloc(window === "head" ? Math.min(size, 256 * 1024) : size - offset);
		const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
		return bytes.toString("utf8", 0, count).split("\n");
	} catch {
		if (!notes.includes("The event log could not be read.")) notes.push("The event log could not be read.");
		return [];
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function* stepEvents(log: NonNullable<CheckTarget["log"]>, window: "head" | "tail", notes: string[]) {
	const lines = readEventWindow(log.dir, window, notes);
	for (const line of window === "head" ? lines : lines.reverse()) {
		let event;
		try { event = JSON.parse(line); } catch { continue; }
		if (event?.subagentStepIndex === log.index) yield event;
	}
}

function readToolOutput(log: NonNullable<CheckTarget["log"]>, tool: string, callId: string, notes: string[]) {
	for (const event of stepEvents(log, "tail", notes)) {
		if (event.toolCallId !== callId) continue;
		if (event.type === "tool_execution_start") break;
		if (event.type === "tool_execution_update") return retainedOutput(tool, event.partialResult);
	}
	notes.push("No update for the in-flight call was found in the event log window.");
}

function readTask(log: NonNullable<CheckTarget["log"]>, notes: string[]) {
	for (const event of stepEvents(log, "head", notes)) {
		if (event.type === "message_end" && event.message?.role === "user") return extractTextFromContent(event.message.content);
	}
	notes.push("The assigned task was not recorded on the step or found in the first event log window.");
}

function readStep(target: DirectTarget, notes: string[]) {
	const { dir, index, sessionId } = target.log!;
	const status = readStatus(dir);
	const step = status?.steps?.[index];
	if (status?.sessionId === sessionId && step?.id === target.id) return step;
	notes.push(status ? "The child is no longer recorded on the status step." : "The status file could not be read.");
}

export function noteChildEnd(target: DirectTarget, notes: string[]): void {
	const state = target.log ? readStep(target, notes)?.status : target.foregroundState?.();
	if (state === "running") return;
	if (target.log && !state) notes.push("The end state is unknown. The assessment describes the earlier snapshot.");
	else notes.push(`The child ended during the check. ${state ? `Its end state was ${state}` : "Its end state is unknown"}. The assessment describes the earlier snapshot.`);
}

function buildSnapshot(target: DirectTarget, checkedAt: number, idPrefix: string, output: AgentProgress["inFlightOutput"], notes: string[] = []): ChildSnapshot {
	const { id, agent, mode, state, progress } = target;
	if (!progress) notes.unshift(CHILD_PROGRESS_NOT_RECORDED);
	if (progress?.recentHistoryCut) notes.push("Earlier recent activity was cut.");
	if (output?.cut) notes.push("Earlier output was cut.");
	if (output?.partial) notes.push("This is the tool's latest partial result and may not be everything the call has printed.");
	return { id, idPrefix, agent, mode, state, task: progress?.task,
		tool: progress?.currentTool, toolRunningMs: progress?.currentToolStartedAt === undefined ? undefined : checkedAt - progress.currentToolStartedAt,
		idleMs: progress?.lastActivityAt === undefined ? undefined : checkedAt - progress.lastActivityAt,
		recentTools: progress?.recentTools?.map(({ tool, args }) => `${tool} ${args}`) ?? [], recentOutput: [...progress?.recentOutput ?? []],
		output: output?.lines ?? [], notes };
}

export function snapshotForegroundChild(target: ForegroundTarget, checkedAt: number, idPrefix: string): ChildSnapshot {
	const { progress } = target;
	return buildSnapshot(target, checkedAt, idPrefix, progress && "inFlightOutput" in progress ? progress.inFlightOutput : undefined);
}

export function snapshotBackgroundChild(target: BackgroundTarget, checkedAt: number, idPrefix: string): ChildSnapshot {
	const { log, progress } = target;
	const notes: string[] = [];
	const output = log && progress?.currentTool && progress.currentToolCallId
		? readToolOutput(log, progress.currentTool, progress.currentToolCallId, notes)
		: undefined;
	if (log && progress?.currentTool && !progress.currentToolCallId) notes.push("The in-flight call's id was not recorded, so its output is unknown.");
	if (log && progress?.task !== undefined && !(progress.currentTool && progress.currentToolCallId)) {
		try { fs.accessSync(path.join(log.dir, "events.jsonl"), fs.constants.R_OK); }
		catch { notes.push("The event log could not be read."); }
	}
	const snapshot = buildSnapshot(target, checkedAt, idPrefix, output, notes);
	if (log) snapshot.task ??= readTask(log, notes);
	return snapshot;
}
