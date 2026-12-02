import fs from "node:fs";
import path from "node:path";
import { ASYNC_DIR, LEGACY_ASYNC_DIR, type AgentProgress, type AsyncStatus, type ChildBackend, type SubagentState } from "../../shared/types.ts";
import { winningAsyncRunEntries } from "../background/async-resume.ts";
import { listStopTargets } from "../background/run-id-resolver.ts";

export interface CheckTarget {
	id: string;
	agent: string;
	label?: string;
	state: string;
	mode: "foreground" | "background" | "nested";
	backend?: ChildBackend;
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
		for (const step of status.steps) {
			if (!step?.id) continue;
			targets.set(step.id, { id: step.id, agent: step.agent, label: step.label, state: step.status,
				mode: "background", backend: step.backend, progress: step });
		}
	}
	return [...targets.values()];
}

type DirectTarget = CheckTarget & { mode: "foreground" | "background" };

export function isInspectable(target: CheckTarget): target is DirectTarget {
	return target.mode !== "nested" && target.backend === "native" && target.state === "running";
}

export function snapshotChild({ id, agent, mode, state, progress }: DirectTarget, checkedAt: number, idPrefix: string) {
	return { id, idPrefix, agent, mode, state, task: progress && "task" in progress ? progress.task : undefined,
		tool: progress?.currentTool, toolRunningMs: progress?.currentToolStartedAt === undefined ? undefined : checkedAt - progress.currentToolStartedAt,
		idleMs: progress?.lastActivityAt === undefined ? undefined : checkedAt - progress.lastActivityAt,
		recentTools: progress?.recentTools?.map(({ tool, args }) => `${tool} ${args}`) ?? [], recentOutput: [...progress?.recentOutput ?? []],
		output: [] as string[], notes: progress ? [] as string[] : ["Progress has not been recorded yet."] };
}
