import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ASYNC_DIR,
	LEGACY_ASYNC_DIR,
	RUN_STATE_ROOT_DIR,
	RESULTS_DIR,
	TEMP_ROOT_DIR,
	type AsyncJobState,
	type AgentProgress,
	type ChildBackend,
	type AsyncStatus,
	type NestedRouteInfo,
	type NestedRunSummary,
	type NestedRunState,
	type NestedStepSummary,
	type SubagentRunMode,
	type SubagentState,
} from "../../shared/types.ts";
import { isSafeNestedPathId, parseNestedPathEnv, sanitizeNestedPath, type NestedPathEntry } from "./nested-path.ts";
import {
	SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV,
	SUBAGENT_PARENT_CHILD_INDEX_ENV,
	SUBAGENT_PARENT_CONTROL_INBOX_ENV,
	SUBAGENT_PARENT_DEPTH_ENV,
	SUBAGENT_PARENT_EVENT_SINK_ENV,
	SUBAGENT_PARENT_PATH_ENV,
	SUBAGENT_PARENT_ROOT_RUN_ID_ENV,
	SUBAGENT_PARENT_RUN_ID_ENV,
} from "./pi-args.ts";
import { parsePiRuntime } from "./pi-spawn.ts";
import { writeAtomicJson } from "../../shared/atomic-json.ts";

export const NESTED_EVENTS_DIR = path.join(RUN_STATE_ROOT_DIR, "nested-subagent-events");
const LEGACY_NESTED_EVENTS_DIR = path.join(TEMP_ROOT_DIR, "nested-subagent-events");
const ROUTE_FILE = "route.json";
const REGISTRY_FILE = "registry.json";
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_STEPS = 12;
const MAX_CHILDREN = 16;
const MAX_DEPTH = 3;

type NestedStatusEventType = "subagent.nested.started" | "subagent.nested.updated" | "subagent.nested.completed";
type NestedControlResultEventType = "subagent.nested.control-result";

export type NestedRoute = NestedRouteInfo;

export interface NestedRunEventRecord {
	type: NestedStatusEventType;
	ts: number;
	rootRunId: string;
	parentRunId: string;
	parentStepIndex?: number;
	capabilityToken: string;
	child: NestedRunSummary;
}

export interface NestedChildEventRecord extends NestedStepSummary {
	type: "subagent.nested.child";
	ts: number;
	rootRunId: string;
	capabilityToken: string;
	runId: string;
	index: number;
}

export type NestedEventRecord = NestedRunEventRecord | NestedChildEventRecord;
type ForegroundOwner = SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never;

export function createForegroundChild(owner: ForegroundOwner | undefined, agent: string, label: string | undefined, index: number): string {
	const id = randomUUID();
	if (owner) {
		owner.children.set(id, { agent, label, index, state: "pending", backend: "undecided" });
		updateForegroundChild(owner, id, { status: "pending" });
	}
	return id;
}

export function setForegroundBackend(owner: ForegroundOwner | undefined, id: string, backend: ChildBackend): void {
	const child = owner?.children.get(id);
	if (!child) return;
	child.backend = backend;
	if (backend === "undecided") child.progress = undefined;
}

export function updateForegroundChild(owner: ForegroundOwner | undefined, id: string, fields: Partial<NestedStepSummary>, progress?: AgentProgress): void {
	const child = owner?.children.get(id);
	if (!owner || !child) return;
	if (progress) child.progress = progress;
	if (fields.index !== undefined) child.index = fields.index;
	if (fields.status) child.state = fields.status === "complete" ? "completed" : fields.status === "paused" ? "interrupted" : fields.status;
	const route = owner.nestedRoute;
	if (!route || route.rootRunId === owner.runId) return;
	try {
		const live = progress && { activityState: progress.activityState, lastActivityAt: progress.lastActivityAt,
			currentTool: progress.currentTool, currentToolStartedAt: progress.currentToolStartedAt, currentPath: progress.currentPath,
			turnCount: progress.turnCount, toolCount: progress.toolCount, children: progress.children, error: progress.error };
		writeNestedEvent(route, { ...live, ...fields, type: "subagent.nested.child", ts: Date.now(), runId: owner.runId, id,
			agent: child.agent, label: child.label, index: child.index, status: child.state });
	} catch (error) {
		console.error("Failed to emit nested foreground child event:", error);
	}
}

type NestedEventInput = Omit<NestedRunEventRecord, "rootRunId" | "capabilityToken"> | Omit<NestedChildEventRecord, "rootRunId" | "capabilityToken">;

export interface NestedControlResultRecord {
	type: NestedControlResultEventType;
	ts: number;
	rootRunId: string;
	capabilityToken: string;
	requestId: string;
	targetId: string;
	ok: boolean;
	message: string;
}

export interface NestedControlRequestRecord {
	type: "subagent.nested.control-request";
	ts: number;
	rootRunId: string;
	capabilityToken: string;
	requestId: string;
	targetId: string;
	action: "interrupt" | "resume";
	message?: string;
}

export interface NestedRegistry {
	rootRunId: string;
	updatedAt: number;
	children: NestedRunSummary[];
	processedEvents: string[];
	terminalChildUpdates?: Record<string, number>;
	terminalRunUpdates?: Record<string, number>;
}

export function isSafeNestedId(value: unknown): value is string {
	return isSafeNestedPathId(value);
}

export function assertSafeNestedId(label: string, value: string): void {
	if (!isSafeNestedId(value)) throw new Error(`${label} must be a non-empty safe id token.`);
}

function assertSafeId(label: string, value: string): void {
	assertSafeNestedId(label, value);
}

function containedPath(base: string, candidate: string): boolean {
	const lexicalBase = path.resolve(base);
	const lexicalCandidate = path.resolve(candidate);
	if (lexicalCandidate !== lexicalBase && !lexicalCandidate.startsWith(`${lexicalBase}${path.sep}`)) return false;
	const canonical = (value: string): string => {
		const resolved = path.resolve(value);
		try { return fs.realpathSync(resolved); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = path.dirname(resolved);
			return parent === resolved ? resolved : path.join(canonical(parent), path.basename(resolved));
		}
	};
	const resolvedBase = canonical(base);
	const resolvedCandidate = canonical(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function commonRouteRoot(route: Pick<NestedRoute, "eventSink" | "controlInbox">): string {
	return path.dirname(path.resolve(route.eventSink));
}

function validateRouteShape(route: NestedRoute): void {
	assertSafeId("rootRunId", route.rootRunId);
	assertSafeId("capabilityToken", route.capabilityToken);
	const root = [NESTED_EVENTS_DIR, LEGACY_NESTED_EVENTS_DIR].find((base) => containedPath(base, route.eventSink));
	if (!root) throw new Error("Nested event sink is outside the subagent nested event root.");
	if (!containedPath(root, route.controlInbox)) throw new Error("Nested control inbox is outside the subagent nested event root.");
	if (commonRouteRoot(route) !== path.dirname(path.resolve(route.controlInbox))) throw new Error("Nested event sink and control inbox must share one route root.");
}

export function createNestedRoute(rootRunId: string): NestedRoute {
	assertSafeId("rootRunId", rootRunId);
	const capabilityToken = randomUUID();
	const routeRoot = path.join(NESTED_EVENTS_DIR, `${rootRunId}-${capabilityToken}`);
	const eventSink = path.join(routeRoot, "events");
	const controlInbox = path.join(routeRoot, "controls");
	fs.mkdirSync(eventSink, { recursive: true, mode: 0o700 });
	fs.mkdirSync(controlInbox, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(routeRoot, ROUTE_FILE), `${JSON.stringify({ rootRunId, capabilityToken, createdAt: Date.now() })}\n`, { mode: 0o600 });
	return { rootRunId, eventSink, controlInbox, capabilityToken };
}

export function resolveNestedRouteFromEnv(env: NodeJS.ProcessEnv = process.env): NestedRoute | undefined {
	const rootRunId = env[SUBAGENT_PARENT_ROOT_RUN_ID_ENV];
	const eventSink = env[SUBAGENT_PARENT_EVENT_SINK_ENV];
	const controlInbox = env[SUBAGENT_PARENT_CONTROL_INBOX_ENV];
	const capabilityToken = env[SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV];
	if (!rootRunId || !eventSink || !controlInbox || !capabilityToken) return undefined;
	const route = { rootRunId, eventSink, controlInbox, capabilityToken };
	validateRouteShape(route);
	const routeFile = path.join(commonRouteRoot(route), ROUTE_FILE);
	const metadata = JSON.parse(fs.readFileSync(routeFile, "utf-8")) as { rootRunId?: unknown; capabilityToken?: unknown };
	if (metadata.rootRunId !== rootRunId || metadata.capabilityToken !== capabilityToken) {
		throw new Error("Nested event route metadata does not match the provided root id and capability token.");
	}
	return route;
}

export function resolveInheritedNestedRouteFromEnv(env: NodeJS.ProcessEnv = process.env): NestedRoute | undefined {
	try {
		return resolveNestedRouteFromEnv(env);
	} catch (error) {
		console.error("Ignoring invalid nested subagent event route:", error);
		return undefined;
	}
}

export function resolveNestedParentAddressFromEnv(env: NodeJS.ProcessEnv = process.env): { parentRunId: string; parentStepIndex?: number; depth: number; path: NestedPathEntry[] } | undefined {
	const parentRunId = env[SUBAGENT_PARENT_RUN_ID_ENV];
	if (!isSafeNestedId(parentRunId)) return undefined;
	const rawIndex = env[SUBAGENT_PARENT_CHILD_INDEX_ENV];
	const parentStepIndex = rawIndex && /^\d+$/.test(rawIndex) ? Number(rawIndex) : undefined;
	const depth = Math.max(1, clampNumber(Number(env[SUBAGENT_PARENT_DEPTH_ENV])) ?? 1);
	const parsedPath = parseNestedPathEnv(env[SUBAGENT_PARENT_PATH_ENV]);
	const nestedPath = parsedPath.length ? parsedPath : [{ runId: parentRunId, ...(parentStepIndex !== undefined ? { stepIndex: parentStepIndex } : {}) }];
	return { parentRunId, ...(parentStepIndex !== undefined ? { parentStepIndex } : {}), depth, path: nestedPath };
}

export function resolveNestedAsyncDir(rootRunId: string, run: NestedRunSummary): string | undefined {
	if (!run.asyncDir || !isSafeNestedId(rootRunId) || !isSafeNestedId(run.id)) return undefined;
	const resolved = path.resolve(run.asyncDir);
	return [RUN_STATE_ROOT_DIR, TEMP_ROOT_DIR].some((base) => {
		const root = path.join(base, "nested-subagent-runs");
		return containedPath(root, resolved) && containedPath(path.join(root, rootRunId, run.id), resolved);
	}) ? resolved : undefined;
}

function clampNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown, max = 512): string | undefined {
	return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function sanitizeTokenUsage(value: unknown): NestedRunSummary["totalTokens"] | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	const input = clampNumber(raw.input);
	const output = clampNumber(raw.output);
	const total = clampNumber(raw.total);
	return input !== undefined && output !== undefined && total !== undefined
		? { input, output, total }
		: undefined;
}

function sanitizeState(value: unknown, fallback: NestedRunState): NestedRunState {
	return value === "queued" || value === "running" || value === "complete" || value === "failed" || value === "paused"
		? value
		: fallback;
}

function retainLive<T>(items: T[], cap: number, live: (item: T) => boolean): T[] {
	let settled = 0;
	return items.filter((item) => live(item) || settled++ < cap);
}

function liveStep(step: NestedStepSummary): boolean {
	return step.status === "pending" || step.status === "running" || hasLiveNestedDescendants(step.children);
}

function sanitizeChildren(value: unknown, depth: number, privateOrigin: boolean): NestedRunSummary[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const children = value.map((child) => sanitizeInternalSummary(child, depth + 1, privateOrigin)).filter((child): child is NestedRunSummary => Boolean(child));
	return retainLive(children, depth < MAX_DEPTH ? MAX_CHILDREN : 0, (child) => hasLiveNestedDescendants([child]));
}

function sanitizeStep(input: unknown, depth: number, privateOrigin = false): NestedStepSummary | undefined {
	if (!input || typeof input !== "object") return undefined;
	const raw = input as Record<string, unknown>;
	const agent = stringValue(raw.agent, 128);
	if (!agent || !isSafeNestedId(raw.id)) return undefined;
	const status = raw.status === "pending" || raw.status === "running" || raw.status === "complete" || raw.status === "completed" || raw.status === "failed" || raw.status === "paused" || raw.status === "interrupted"
		? raw.status
		: "pending";
	return {
		id: raw.id,
		agent,
		status,
		...(stringValue(raw.label, 512) ? { label: stringValue(raw.label, 512) } : {}),
		...(clampNumber(raw.index) !== undefined ? { index: clampNumber(raw.index) } : {}),
		...(clampNumber(raw.lastUpdate) !== undefined ? { lastUpdate: clampNumber(raw.lastUpdate) } : {}),
		...(stringValue(raw.sessionFile, 2048) ? { sessionFile: stringValue(raw.sessionFile, 2048) } : {}),
		...(raw.activityState === "active_long_running" || raw.activityState === "needs_attention" ? { activityState: raw.activityState } : {}),
		...(clampNumber(raw.lastActivityAt) !== undefined ? { lastActivityAt: clampNumber(raw.lastActivityAt) } : {}),
		...(stringValue(raw.currentTool, 128) ? { currentTool: stringValue(raw.currentTool, 128) } : {}),
		...(clampNumber(raw.currentToolStartedAt) !== undefined ? { currentToolStartedAt: clampNumber(raw.currentToolStartedAt) } : {}),
		...(stringValue(raw.currentPath, 2048) ? { currentPath: stringValue(raw.currentPath, 2048) } : {}),
		...(clampNumber(raw.turnCount) !== undefined ? { turnCount: clampNumber(raw.turnCount) } : {}),
		...(clampNumber(raw.toolCount) !== undefined ? { toolCount: clampNumber(raw.toolCount) } : {}),
		...(clampNumber(raw.startedAt) !== undefined ? { startedAt: clampNumber(raw.startedAt) } : {}),
		...(clampNumber(raw.endedAt) !== undefined ? { endedAt: clampNumber(raw.endedAt) } : {}),
		...(stringValue(raw.error, 1024) ? { error: stringValue(raw.error, 1024) } : {}),
		...(Array.isArray(raw.children) ? { children: sanitizeChildren(raw.children, depth, privateOrigin) } : {}),
	};
}

export function sanitizeSummary(input: unknown, depth = 0): NestedRunSummary | undefined {
	return sanitizeInternalSummary(input, depth, false);
}

function sanitizeInternalSummary(input: unknown, depth = 0, privateOrigin = true): NestedRunSummary | undefined {
	if (!input || typeof input !== "object") return undefined;
	const raw = input as Record<string, unknown>;
	if (!isSafeNestedId(raw.id) || !isSafeNestedId(raw.parentRunId)) return undefined;
	let runtime: NestedRunSummary["runtime"];
	try {
		if ("runtime" in raw) runtime = parsePiRuntime(raw.runtime, "nested origin");
	} catch { return undefined; }
	if ("sessionRoot" in raw && (typeof raw.sessionRoot !== "string" || !path.isAbsolute(raw.sessionRoot))) return undefined;
	const pathParts = sanitizeNestedPath(raw.path);
	const steps = Array.isArray(raw.steps)
		? retainLive(raw.steps.map((step) => sanitizeStep(step, depth + 1, privateOrigin)).filter((step): step is NestedStepSummary => Boolean(step)), MAX_STEPS, liveStep)
		: undefined;
	const totalTokens = sanitizeTokenUsage(raw.totalTokens);
	const totalCost = typeof raw.totalCost === "number" && Number.isFinite(raw.totalCost) ? raw.totalCost : undefined;
	return {
		id: raw.id,
		...(privateOrigin && runtime ? { runtime } : {}),
		...(privateOrigin && typeof raw.sessionRoot === "string" ? { sessionRoot: raw.sessionRoot } : {}),
		parentRunId: raw.parentRunId,
		...(clampNumber(raw.parentStepIndex) !== undefined ? { parentStepIndex: clampNumber(raw.parentStepIndex) } : {}),
		...(stringValue(raw.parentAgent, 128) ? { parentAgent: stringValue(raw.parentAgent, 128) } : {}),
		depth: Math.max(0, clampNumber(raw.depth) ?? 0),
		path: pathParts,
		state: sanitizeState(raw.state, "running"),
		...(stringValue(raw.asyncDir, 2048) ? { asyncDir: stringValue(raw.asyncDir, 2048) } : {}),
		...(clampNumber(raw.pid) !== undefined && clampNumber(raw.pid)! > 0 && Number.isInteger(clampNumber(raw.pid)) ? { pid: clampNumber(raw.pid) } : {}),
		...(stringValue(raw.sessionId, 256) ? { sessionId: stringValue(raw.sessionId, 256) } : {}),
		...(stringValue(raw.sessionFile, 2048) ? { sessionFile: stringValue(raw.sessionFile, 2048) } : {}),
		...(raw.ownerState === "live" || raw.ownerState === "gone" || raw.ownerState === "unknown" ? { ownerState: raw.ownerState } : {}),
		...(stringValue(raw.controlInbox, 2048) ? { controlInbox: stringValue(raw.controlInbox, 2048) } : {}),
		...(stringValue(raw.capabilityToken, 128) ? { capabilityToken: stringValue(raw.capabilityToken, 128) } : {}),
		...(raw.mode === "single" || raw.mode === "parallel" || raw.mode === "chain" ? { mode: raw.mode } : {}),
		...(stringValue(raw.agent, 128) ? { agent: stringValue(raw.agent, 128) } : {}),
		...(Array.isArray(raw.agents) ? { agents: raw.agents.map((agent) => stringValue(agent, 128)).filter((agent): agent is string => Boolean(agent)).slice(0, MAX_STEPS) } : {}),
		...(clampNumber(raw.currentStep) !== undefined ? { currentStep: clampNumber(raw.currentStep) } : {}),
		...(clampNumber(raw.chainStepCount) !== undefined ? { chainStepCount: clampNumber(raw.chainStepCount) } : {}),
		...(raw.activityState === "active_long_running" || raw.activityState === "needs_attention" ? { activityState: raw.activityState } : {}),
		...(clampNumber(raw.lastActivityAt) !== undefined ? { lastActivityAt: clampNumber(raw.lastActivityAt) } : {}),
		...(stringValue(raw.currentTool, 128) ? { currentTool: stringValue(raw.currentTool, 128) } : {}),
		...(clampNumber(raw.currentToolStartedAt) !== undefined ? { currentToolStartedAt: clampNumber(raw.currentToolStartedAt) } : {}),
		...(stringValue(raw.currentPath, 2048) ? { currentPath: stringValue(raw.currentPath, 2048) } : {}),
		...(clampNumber(raw.turnCount) !== undefined ? { turnCount: clampNumber(raw.turnCount) } : {}),
		...(clampNumber(raw.toolCount) !== undefined ? { toolCount: clampNumber(raw.toolCount) } : {}),
		...(totalTokens ? { totalTokens } : {}),
		...(totalCost !== undefined ? { totalCost } : {}),
		...(clampNumber(raw.startedAt) !== undefined ? { startedAt: clampNumber(raw.startedAt) } : {}),
		...(clampNumber(raw.endedAt) !== undefined ? { endedAt: clampNumber(raw.endedAt) } : {}),
		...(clampNumber(raw.lastUpdate) !== undefined ? { lastUpdate: clampNumber(raw.lastUpdate) } : {}),
		...(stringValue(raw.error, 1024) ? { error: stringValue(raw.error, 1024) } : {}),
		...(steps && steps.length > 0 ? { steps } : {}),
		...(Array.isArray(raw.children) ? { children: sanitizeChildren(raw.children, depth, privateOrigin) } : {}),
	};
}

function parseRecord(content: string, route: NestedRoute): NestedEventRecord | undefined {
	if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_BYTES) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const raw = parsed as Record<string, unknown>;
	if (raw.rootRunId !== route.rootRunId || raw.capabilityToken !== route.capabilityToken) return undefined;
	if (raw.type === "subagent.nested.child") {
		const step = sanitizeStep(raw, 0, true);
		if (!step || !isSafeNestedId(raw.runId) || !Number.isInteger(raw.index) || (raw.index as number) < 0 || clampNumber(raw.ts) === undefined) return undefined;
		return { ...step, type: raw.type, ts: raw.ts as number, runId: raw.runId, index: raw.index as number, rootRunId: route.rootRunId, capabilityToken: route.capabilityToken };
	}
	if (raw.type !== "subagent.nested.started" && raw.type !== "subagent.nested.updated" && raw.type !== "subagent.nested.completed") return undefined;
	if (!isSafeNestedId(raw.parentRunId)) return undefined;
	const ts = clampNumber(raw.ts);
	if (ts === undefined) return undefined;
	const child = sanitizeInternalSummary(raw.child);
	if (!child || child.id === route.rootRunId) return undefined;
	const routedChild: NestedRunSummary = {
		...child,
		controlInbox: route.controlInbox,
		capabilityToken: route.capabilityToken,
		ownerState: child.ownerState ?? "unknown",
	};
	return {
		type: raw.type,
		ts,
		rootRunId: route.rootRunId,
		parentRunId: raw.parentRunId,
		...(clampNumber(raw.parentStepIndex) !== undefined ? { parentStepIndex: clampNumber(raw.parentStepIndex) } : {}),
		capabilityToken: route.capabilityToken,
		child: routedChild,
	};
}

export function parseNestedEventRecords(content: string, route: NestedRoute): NestedEventRecord[] {
	if (!content.includes("\n")) {
		const record = parseRecord(content.trim(), route);
		return record ? [record] : [];
	}
	return content.split("\n")
		.slice(0, content.endsWith("\n") ? undefined : -1)
		.map((line) => line.trim() ? parseRecord(line, route) : undefined)
		.filter((event): event is NestedEventRecord => Boolean(event));
}

function terminal(state: NestedRunState): boolean {
	return state === "complete" || state === "failed" || state === "paused";
}

type UpdatedSummary = NestedRunSummary & { lastUpdate: number };

function mergeSummary(existing: NestedRunSummary | undefined, incoming: UpdatedSummary): NestedRunSummary {
	if (!existing) return incoming;
	const existingUpdate = existing.lastUpdate ?? 0;
	const incomingUpdate = incoming.lastUpdate;
	if (incomingUpdate < existingUpdate) return existing;
	if (terminal(existing.state) && !terminal(incoming.state)) return existing;
	if (terminal(existing.state) && terminal(incoming.state) && incomingUpdate === existingUpdate) return existing;
	const preserveOrigins = (summary: NestedRunSummary): NestedRunSummary => {
		const known = findNestedRun([existing], summary.id);
		return {
			...summary,
			...(known?.runtime && known.sessionRoot ? { runtime: known.runtime, sessionRoot: known.sessionRoot } : {}),
			...(summary.children ? { children: summary.children.map(preserveOrigins) } : {}),
			...(summary.steps ? { steps: summary.steps.map((step) => ({
				...step,
				...(step.children ? { children: step.children.map(preserveOrigins) } : {}),
			})) } : {}),
		};
	};
	return {
		...existing,
		...preserveOrigins(incoming),
		state: incoming.state,
		lastUpdate: Math.max(existingUpdate, incomingUpdate),
	};
}

function attachChild(children: NestedRunSummary[], { parentRunId, ts }: NestedRunEventRecord, incoming: UpdatedSummary): NestedRunSummary[] {
	let updated = false;
	// A run read before its parent sits at the root until an event finds the parent.
	const orphan = children.find((item) => item.id === incoming.id);
	const walk = (items: NestedRunSummary[]): NestedRunSummary[] => items.map((item) => {
		if (item.id === parentRunId) {
			const existingChildren = item.children ?? [];
			const childIndex = existingChildren.findIndex((child) => child.id === incoming.id);
			const nextChild = mergeSummary(existingChildren[childIndex] ?? orphan, incoming);
			const nextChildren = childIndex >= 0
				? existingChildren.map((child, index) => index === childIndex ? nextChild : child)
				: [...existingChildren, nextChild];
			updated = true;
			return { ...item, children: retainLive(nextChildren, MAX_CHILDREN, (child) => hasLiveNestedDescendants([child])), lastUpdate: Math.max(item.lastUpdate ?? 0, ts) };
		}
		if (!item.children?.length) return item;
		const nextChildren = walk(item.children);
		return nextChildren === item.children ? item : { ...item, children: nextChildren };
	});
	const next = walk(children);
	if (updated) return orphan ? next.filter((item) => item.id !== incoming.id) : next;
	const childIndex = next.findIndex((child) => child.id === incoming.id);
	const nextChild = mergeSummary(next[childIndex], incoming);
	return childIndex >= 0
		? next.map((child, index) => index === childIndex ? nextChild : child)
		: retainLive([...next, nextChild], MAX_CHILDREN, (child) => hasLiveNestedDescendants([child]));
}

export function applyNestedEvent(registry: NestedRegistry, event: NestedEventRecord): NestedRegistry {
	if (event.type === "subagent.nested.child") {
		const run = findNestedRun(registry.children, event.runId);
		if (!run) return registry;
		const existing = run.steps?.find((step) => step.id === event.id);
		const key = `${event.runId}/${event.id}`;
		const terminalUpdate = registry.terminalChildUpdates?.[key];
		const terminal = event.status !== "running" && event.status !== "pending";
		if (Math.max(existing?.lastUpdate ?? 0, terminalUpdate ?? 0) > event.ts
			|| (!terminal && (terminalUpdate !== undefined || (existing && existing.status !== "running" && existing.status !== "pending")))
			|| (existing?.status === "running" && event.status === "pending")) return registry;
		// Display caps and the event cache must not erase a child's terminal guard.
		if (terminal) (registry.terminalChildUpdates ??= {})[key] = event.ts;
		const { type, ts, rootRunId, capabilityToken, runId, ...step } = event;
		run.steps = retainLive([...(run.steps ?? []).filter((entry) => entry.id !== step.id), { ...step, lastUpdate: ts }].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)), MAX_STEPS, liveStep);
		return { ...registry, updatedAt: Math.max(registry.updatedAt, ts) };
	}
	const state = event.type === "subagent.nested.completed" && event.child.state === "running" ? "complete" : event.child.state;
	const incoming = { ...event.child, state, lastUpdate: event.child.lastUpdate ?? event.ts };
	const settledAt = registry.terminalRunUpdates?.[incoming.id];
	if (terminal(state)) {
		(registry.terminalRunUpdates ??= Object.create(null))[incoming.id] = Math.max(settledAt ?? incoming.lastUpdate, incoming.lastUpdate);
	} else if (settledAt !== undefined && settledAt >= incoming.lastUpdate) return registry;
	return {
		...registry,
		updatedAt: Math.max(registry.updatedAt, event.ts),
		children: attachChild(registry.children, event, incoming),
	};
}

function registryPath(route: NestedRoute): string {
	return path.join(commonRouteRoot(route), REGISTRY_FILE);
}

export function findNestedRouteForRootId(rootRunId: string): NestedRoute | undefined {
	assertSafeId("rootRunId", rootRunId);
	let entries: string[];
	try {
		entries = [NESTED_EVENTS_DIR, LEGACY_NESTED_EVENTS_DIR].flatMap((base) => {
			try { return fs.readdirSync(base).map((entry) => path.join(base, entry)); } catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	for (const entry of entries) {
		if (!path.basename(entry).startsWith(`${rootRunId}-`)) continue;
		const routeRoot = entry;
		try {
			const metadata = JSON.parse(fs.readFileSync(path.join(routeRoot, ROUTE_FILE), "utf-8")) as { rootRunId?: unknown; capabilityToken?: unknown };
			if (metadata.rootRunId !== rootRunId || typeof metadata.capabilityToken !== "string") continue;
			const route = {
				rootRunId,
				eventSink: path.join(routeRoot, "events"),
				controlInbox: path.join(routeRoot, "controls"),
				capabilityToken: metadata.capabilityToken,
			};
			validateRouteShape(route);
			return route;
		} catch {
			continue;
		}
	}
	return undefined;
}

export function isLegacyNestedRoute(route: NestedRoute): boolean {
	validateRouteShape(route);
	return containedPath(LEGACY_NESTED_EVENTS_DIR, route.eventSink);
}

export interface NestedProjectionOptions {
	readOnlyLegacy?: boolean;
}

export function projectNestedRegistryForRoot(rootRunId: string, options: NestedProjectionOptions = {}): NestedRegistry | undefined {
	const route = findNestedRouteForRootId(rootRunId);
	return route ? projectNestedEvents(route, options) : undefined;
}

export function findNestedRun(children: NestedRunSummary[] | undefined, id: string): NestedRunSummary | undefined {
	if (!children?.length) return undefined;
	for (const child of children) {
		if (child.id === id) return child;
		const nested = findNestedRun(child.children, id) ?? findNestedRun(child.steps?.flatMap((step) => step.children ?? []), id);
		if (nested) return nested;
	}
	return undefined;
}

export interface NestedRunMatch {
	rootRunId: string;
	route: NestedRoute;
	run: NestedRunSummary;
}

export interface NestedRunResolutionScope {
	routes: NestedRoute[];
	descendantOf?: { parentRunId: string; parentStepIndex?: number };
}

function collectNestedRuns(children: NestedRunSummary[] | undefined, output: NestedRunSummary[] = []): NestedRunSummary[] {
	for (const child of children ?? []) {
		output.push(child);
		collectNestedRuns(child.children, output);
		collectNestedRuns(child.steps?.flatMap((step) => step.children ?? []), output);
	}
	return output;
}

function collectScopedNestedRuns(children: NestedRunSummary[] | undefined, scope: NestedRunResolutionScope["descendantOf"], output: NestedRunSummary[] = []): NestedRunSummary[] {
	if (!scope) return collectNestedRuns(children, output);
	for (const child of children ?? []) {
		if (child.parentRunId === scope.parentRunId && (scope.parentStepIndex === undefined || child.parentStepIndex === scope.parentStepIndex)) {
			collectNestedRuns([child], output);
			continue;
		}
		collectScopedNestedRuns(child.children, scope, output);
		collectScopedNestedRuns(child.steps?.flatMap((step) => step.children ?? []), scope, output);
	}
	return output;
}

function listNestedRoutes(): NestedRoute[] {
	let entries: string[];
	try {
		entries = [NESTED_EVENTS_DIR, LEGACY_NESTED_EVENTS_DIR].flatMap((base) => {
			try { return fs.readdirSync(base).map((entry) => path.join(base, entry)); } catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const routes: NestedRoute[] = [];
	for (const entry of entries) {
		const routeRoot = entry;
		try {
			const metadata = JSON.parse(fs.readFileSync(path.join(routeRoot, ROUTE_FILE), "utf-8")) as { rootRunId?: unknown; capabilityToken?: unknown };
			if (typeof metadata.rootRunId !== "string" || typeof metadata.capabilityToken !== "string") continue;
			const route = {
				rootRunId: metadata.rootRunId,
				eventSink: path.join(routeRoot, "events"),
				controlInbox: path.join(routeRoot, "controls"),
				capabilityToken: metadata.capabilityToken,
			};
			validateRouteShape(route);
			routes.push(route);
		} catch {
			continue;
		}
	}
	return routes;
}

export function findNestedRunMatchesById(id: string, options: { prefix?: boolean; scope?: NestedRunResolutionScope } & NestedProjectionOptions = {}): NestedRunMatch[] {
	assertSafeId("id", id);
	const matches: NestedRunMatch[] = [];
	const persistentIds = new Set<string>();
	const authorityId = (route: NestedRoute, run: NestedRunSummary) => JSON.stringify([route.rootRunId, route.capabilityToken, run.id]);
	for (const route of options.scope?.routes ?? listNestedRoutes()) {
		try {
			const registry = projectNestedEvents(route, options);
			const persistent = containedPath(NESTED_EVENTS_DIR, route.eventSink);
			if (persistent) {
				// Shadow before descendant filtering so stale legacy scope cannot revive a moved run.
				for (const run of collectNestedRuns(registry.children)) persistentIds.add(authorityId(route, run));
			}
			for (const run of collectScopedNestedRuns(registry.children, options.scope?.descendantOf)) {
				if (options.prefix ? run.id.startsWith(id) : run.id === id) {
					matches.push({ rootRunId: route.rootRunId, route, run });
				}
			}
		} catch {
			continue;
		}
	}
	return matches.filter(({ route, run }) => !containedPath(LEGACY_NESTED_EVENTS_DIR, route.eventSink) || !persistentIds.has(authorityId(route, run)));
}

export function findNestedRunById(id: string): { rootRunId: string; run: NestedRunSummary } | undefined {
	const match = findNestedRunMatchesById(id)[0];
	return match ? { rootRunId: match.rootRunId, run: match.run } : undefined;
}

export function readNestedRegistry(route: NestedRoute): NestedRegistry {
	validateRouteShape(route);
	try {
		const parsed = JSON.parse(fs.readFileSync(registryPath(route), "utf-8")) as NestedRegistry;
		let terminalRunUpdates: Record<string, number> | undefined;
		if (parsed.terminalRunUpdates && typeof parsed.terminalRunUpdates === "object" && !Array.isArray(parsed.terminalRunUpdates)) {
			terminalRunUpdates = Object.create(null) as Record<string, number>;
			for (const [id, ts] of Object.entries(parsed.terminalRunUpdates)) {
				if (isSafeNestedId(id) && clampNumber(ts) !== undefined) terminalRunUpdates[id] = ts;
			}
		}
		return {
			...(terminalRunUpdates ? { terminalRunUpdates } : {}),
			rootRunId: route.rootRunId,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
			children: Array.isArray(parsed.children) ? parsed.children.map((child) => sanitizeInternalSummary(child)).filter((child): child is NestedRunSummary => Boolean(child)) : [],
			processedEvents: Array.isArray(parsed.processedEvents) ? parsed.processedEvents.filter((item): item is string => typeof item === "string") : [],
			...(parsed.terminalChildUpdates ? { terminalChildUpdates: Object.fromEntries(
				Object.entries(parsed.terminalChildUpdates).filter(([key, ts]) => {
					const ids = key.split("/");
					return ids.length === 2 && ids.every(isSafeNestedId) && clampNumber(ts) !== undefined;
				}),
			) } : {}),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { rootRunId: route.rootRunId, updatedAt: 0, children: [], processedEvents: [] };
	}
}

export function projectNestedEvents(route: NestedRoute, options: NestedProjectionOptions = {}): NestedRegistry {
	validateRouteShape(route);
	const saved = readNestedRegistry(route);
	const writable = !options.readOnlyLegacy || !isLegacyNestedRoute(route);
	// A checkpoint saved without settlements gets them back from the event files it already applied.
	const recover = writable && !saved.terminalRunUpdates;
	let registry: NestedRegistry = recover ? { ...saved, terminalRunUpdates: Object.create(null) } : saved;
	const seen = new Set(registry.processedEvents);
	let changed = recover && seen.size > 0;
	// A step for an absent run waits for its start unless the run settled at or after the step.
	const awaitsRun = (event: NestedChildEventRecord) => !findNestedRun(registry.children, event.runId)
		&& !((registry.terminalRunUpdates?.[event.runId] ?? -Infinity) >= event.ts);
	const pendingChildren: Array<{ entry: string; event: NestedChildEventRecord }> = [];
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(route.eventSink).filter((entry) => entry.endsWith(".json") || entry.endsWith(".jsonl")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// Settlements come first, so a start the old checkpoint forgot cannot revive a finished run.
	if (recover) {
		const applied = entries.filter((entry) => seen.has(entry));
		if (applied.length !== seen.size) return saved;
		entries = [...applied, ...entries.filter((entry) => !seen.has(entry))];
	}
	for (const entry of entries) {
		const applied = seen.has(entry);
		if (applied && !recover) continue;
		const eventPath = path.join(route.eventSink, entry);
		if (!containedPath(route.eventSink, eventPath)) continue;
		let content: string;
		try {
			const stat = fs.statSync(eventPath);
			if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) continue;
			content = fs.readFileSync(eventPath, "utf-8");
		} catch {
			// An applied file is never read again, so the recovery waits until it can be read.
			if (applied) return saved;
			continue;
		}
		if (applied) {
			for (const event of parseNestedEventRecords(content, route)) {
				if (event.type === "subagent.nested.child" || !(event.type === "subagent.nested.completed" || terminal(event.child.state))) continue;
				// Only a run the checkpoint shows as live and no newer than this event is settled; any other just gets its settlement recorded.
				const shown = findNestedRun(registry.children, event.child.id);
				const live = shown !== undefined && !terminal(shown.state) && (shown.lastUpdate ?? 0) <= (event.child.lastUpdate ?? event.ts);
				const next = applyNestedEvent(live ? registry : { ...registry, children: [] }, event);
				if (live) registry = next;
			}
			continue;
		}
		let deferred = false;
		for (const event of parseNestedEventRecords(content, route)) {
			if (event.type === "subagent.nested.child" && !findNestedRun(registry.children, event.runId)) {
				deferred = true;
				pendingChildren.push({ entry, event });
				continue;
			}
			registry = applyNestedEvent(registry, event);
			changed = true;
		}
		if (deferred) continue;
		seen.add(entry);
		changed = true;
	}
	for (const { entry, event } of pendingChildren) {
		if (awaitsRun(event)) continue;
		registry = applyNestedEvent(registry, event);
		if (pendingChildren.every((pending) => pending.entry !== entry || !awaitsRun(pending.event))) seen.add(entry);
		changed = true;
	}
	if (changed) {
		registry = { ...registry, processedEvents: [...seen] };
		// Parent projection is the only writer to this sidecar registry. Child and
		// runner processes only create immutable event files, so parent status.json
		// remains owned by the existing runner writer and is never rewritten here.
		if (writable) writeAtomicJson(registryPath(route), registry);
	}
	return registry;
}

function writeRouteRecord(dir: string, ts: number, payload: object): string {
	const content = `${JSON.stringify(payload)}\n`;
	if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_BYTES) throw new Error("Nested route record exceeds the maximum size.");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const name = `${String(ts).padStart(13, "0")}-${randomUUID()}.json`;
	const tmp = path.join(dir, `.${name}.tmp`);
	const finalPath = path.join(dir, name);
	fs.writeFileSync(tmp, content, { mode: 0o600 });
	fs.renameSync(tmp, finalPath);
	return finalPath;
}

export function writeNestedEvent(route: NestedRoute, event: NestedEventInput): void {
	validateRouteShape(route);
	const steps = event.type === "subagent.nested.child" ? undefined : event.child.steps;
	let record: NestedEventRecord = {
		...event,
		...(event.type !== "subagent.nested.child" ? { child: { ...event.child, steps: undefined } } : {}),
		rootRunId: route.rootRunId,
		capabilityToken: route.capabilityToken,
	};
	if (record.type === "subagent.nested.child") {
		const step = sanitizeStep(record, 0, true);
		if (!step) throw new Error("Nested event record failed validation.");
		const { type, ts, rootRunId, capabilityToken, runId, index } = record;
		record = { ...step, type, ts, rootRunId, capabilityToken, runId, index };
		if (Buffer.byteLength(`${JSON.stringify(record)}\n`) > MAX_EVENT_BYTES) {
			const { id, agent, label, status } = step;
			record = { type, ts, rootRunId, capabilityToken, runId, id, agent, label, status, index };
		}
	}
	const sanitized = parseRecord(JSON.stringify(record), route);
	if (!sanitized) throw new Error("Nested event record failed validation.");
	writeRouteRecord(route.eventSink, sanitized.ts, sanitized);
	if (event.type !== "subagent.nested.child") {
		for (const [index, step] of (steps ?? []).entries()) {
			if (!step.id) continue;
			writeNestedEvent(route, { ...step, type: "subagent.nested.child", ts: event.ts, runId: event.child.id, index: step.index ?? index });
		}
	}
}

function parseControlRequest(content: string, route: NestedRoute): NestedControlRequestRecord | undefined {
	if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_BYTES) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const raw = parsed as Record<string, unknown>;
	if (raw.type !== "subagent.nested.control-request") return undefined;
	if (raw.rootRunId !== route.rootRunId || raw.capabilityToken !== route.capabilityToken) return undefined;
	if (!isSafeNestedId(raw.requestId) || !isSafeNestedId(raw.targetId)) return undefined;
	if (raw.action !== "interrupt" && raw.action !== "resume") return undefined;
	const ts = clampNumber(raw.ts);
	if (ts === undefined) return undefined;
	return {
		type: "subagent.nested.control-request",
		ts,
		rootRunId: route.rootRunId,
		capabilityToken: route.capabilityToken,
		requestId: raw.requestId,
		targetId: raw.targetId,
		action: raw.action,
		...(stringValue(raw.message, 16_000) ? { message: stringValue(raw.message, 16_000) } : {}),
	};
}

function parseControlResult(content: string, route: NestedRoute): NestedControlResultRecord | undefined {
	if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_BYTES) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const raw = parsed as Record<string, unknown>;
	if (raw.type !== "subagent.nested.control-result") return undefined;
	if (raw.rootRunId !== route.rootRunId || raw.capabilityToken !== route.capabilityToken) return undefined;
	if (!isSafeNestedId(raw.requestId) || !isSafeNestedId(raw.targetId)) return undefined;
	const ts = clampNumber(raw.ts);
	if (ts === undefined || typeof raw.ok !== "boolean") return undefined;
	return {
		type: "subagent.nested.control-result",
		ts,
		rootRunId: route.rootRunId,
		capabilityToken: route.capabilityToken,
		requestId: raw.requestId,
		targetId: raw.targetId,
		ok: raw.ok,
		message: stringValue(raw.message, 16_000) ?? (raw.ok ? "Control request completed." : "Control request failed."),
	};
}

export function writeNestedControlRequest(route: NestedRoute, request: Omit<NestedControlRequestRecord, "type" | "rootRunId" | "capabilityToken">): string {
	validateRouteShape(route);
	assertSafeId("requestId", request.requestId);
	assertSafeId("targetId", request.targetId);
	const record: NestedControlRequestRecord = {
		type: "subagent.nested.control-request",
		...request,
		rootRunId: route.rootRunId,
		capabilityToken: route.capabilityToken,
	};
	const sanitized = parseControlRequest(JSON.stringify(record), route);
	if (!sanitized) throw new Error("Nested control request failed validation.");
	return writeRouteRecord(route.controlInbox, sanitized.ts, sanitized);
}

export function readNestedControlRequests(route: NestedRoute): Array<NestedControlRequestRecord & { filePath: string }> {
	validateRouteShape(route);
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(route.controlInbox).filter((entry) => entry.endsWith(".json")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const requests: Array<NestedControlRequestRecord & { filePath: string }> = [];
	for (const entry of entries) {
		const filePath = path.join(route.controlInbox, entry);
		if (!containedPath(route.controlInbox, filePath)) continue;
		try {
			const stat = fs.statSync(filePath);
			if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) continue;
			const request = parseControlRequest(fs.readFileSync(filePath, "utf-8"), route);
			if (request) requests.push({ ...request, filePath });
		} catch {
			continue;
		}
	}
	return requests;
}

export function writeNestedControlResult(route: NestedRoute, result: Omit<NestedControlResultRecord, "type" | "rootRunId" | "capabilityToken">): void {
	validateRouteShape(route);
	assertSafeId("requestId", result.requestId);
	assertSafeId("targetId", result.targetId);
	const record: NestedControlResultRecord = {
		type: "subagent.nested.control-result",
		...result,
		rootRunId: route.rootRunId,
		capabilityToken: route.capabilityToken,
	};
	const sanitized = parseControlResult(JSON.stringify(record), route);
	if (!sanitized) throw new Error("Nested control result failed validation.");
	writeRouteRecord(route.eventSink, sanitized.ts, sanitized);
}

export function readNestedControlResults(route: NestedRoute): NestedControlResultRecord[] {
	validateRouteShape(route);
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(route.eventSink).filter((entry) => entry.endsWith(".json") || entry.endsWith(".jsonl")).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const results: NestedControlResultRecord[] = [];
	for (const entry of entries) {
		const eventPath = path.join(route.eventSink, entry);
		if (!containedPath(route.eventSink, eventPath)) continue;
		try {
			const stat = fs.statSync(eventPath);
			if (!stat.isFile() || stat.size > MAX_EVENT_BYTES) continue;
			const content = fs.readFileSync(eventPath, "utf-8");
			const lines = content.includes("\n") ? content.split("\n").filter((line) => line.trim()) : [content];
			for (const line of lines) {
				const result = parseControlResult(line, route);
				if (result) results.push(result);
			}
		} catch {
			continue;
		}
	}
	return results;
}

export function nestedRouteEnv(route: NestedRoute): Record<string, string> {
	return {
		[SUBAGENT_PARENT_EVENT_SINK_ENV]: route.eventSink,
		[SUBAGENT_PARENT_CONTROL_INBOX_ENV]: route.controlInbox,
		[SUBAGENT_PARENT_ROOT_RUN_ID_ENV]: route.rootRunId,
		[SUBAGENT_PARENT_CAPABILITY_TOKEN_ENV]: route.capabilityToken,
	};
}

export function attachRootChildrenToSteps<T extends { children?: NestedRunSummary[]; index?: number }>(rootRunId: string, steps: T[] | undefined, children: NestedRunSummary[] | undefined): void {
	if (!steps?.length) return;
	for (const step of steps) {
		step.children = undefined;
	}
	if (!children?.length) return;
	for (const child of children) {
		if (child.parentRunId !== rootRunId || child.parentStepIndex === undefined) continue;
		const step = steps.find((candidate, index) => (candidate.index ?? index) === child.parentStepIndex);
		if (!step) continue;
		step.children ??= [];
		step.children = retainLive([...step.children.filter((existing) => existing.id !== child.id), child], MAX_CHILDREN, (entry) => hasLiveNestedDescendants([entry]));
	}
}

export function updateAsyncJobNestedProjection(job: AsyncJobState): void {
	if (!job.nestedRoute) return;
	const registry = projectNestedEvents(job.nestedRoute);
	job.nestedChildren = registry.children;
	attachRootChildrenToSteps(job.asyncId, job.steps, registry.children);
}

export function updateForegroundNestedProjection(control: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never): void {
	if (!control.nestedRoute) return;
	const registry = projectNestedEvents(control.nestedRoute);
	control.nestedChildren = registry.children;
}

export function hasLiveNestedDescendants(children: NestedRunSummary[] | undefined): boolean {
	if (!children?.length) return false;
	for (const child of children) {
		if (!terminal(child.state)) return true;
		if (child.steps?.some(liveStep)) return true;
		if (hasLiveNestedDescendants(child.children)) return true;
		if (hasLiveNestedDescendants(child.steps?.flatMap((step) => step.children ?? []))) return true;
	}
	return false;
}

export function nestedSummaryFromAsyncStatus(status: AsyncStatus, asyncDir: string, fallback: { id: string; parentRunId: string; parentStepIndex?: number; depth: number; path?: Array<{ runId: string; stepIndex?: number; agent?: string }>; mode?: SubagentRunMode; ts: number }): NestedRunSummary {
	return {
		id: status.runId || fallback.id,
		parentRunId: fallback.parentRunId,
		...(fallback.parentStepIndex !== undefined ? { parentStepIndex: fallback.parentStepIndex } : {}),
		depth: fallback.depth,
		path: fallback.path ?? [{ runId: fallback.parentRunId, ...(fallback.parentStepIndex !== undefined ? { stepIndex: fallback.parentStepIndex } : {}) }],
		asyncDir,
		...(status.pid ? { pid: status.pid } : {}),
		...(status.sessionId ? { sessionId: status.sessionId } : {}),
		mode: status.mode ?? fallback.mode,
		state: status.state,
		...(status.currentStep !== undefined ? { currentStep: status.currentStep } : {}),
		...(status.chainStepCount !== undefined ? { chainStepCount: status.chainStepCount } : {}),
		...(status.activityState ? { activityState: status.activityState } : {}),
		...(status.lastActivityAt !== undefined ? { lastActivityAt: status.lastActivityAt } : {}),
		...(status.currentTool ? { currentTool: status.currentTool } : {}),
		...(status.currentToolStartedAt !== undefined ? { currentToolStartedAt: status.currentToolStartedAt } : {}),
		...(status.currentPath ? { currentPath: status.currentPath } : {}),
		...(status.turnCount !== undefined ? { turnCount: status.turnCount } : {}),
		...(status.toolCount !== undefined ? { toolCount: status.toolCount } : {}),
		...(status.totalTokens ? { totalTokens: status.totalTokens } : {}),
		...(status.totalCost !== undefined ? { totalCost: status.totalCost } : {}),
		...(status.startedAt !== undefined ? { startedAt: status.startedAt } : { startedAt: fallback.ts }),
		...(status.endedAt !== undefined ? { endedAt: status.endedAt } : {}),
		lastUpdate: status.lastUpdate ?? fallback.ts,
		...(status.sessionFile ? { sessionFile: status.sessionFile } : {}),
		...(status.steps?.length ? { steps: status.steps.map((step, index) => ({
			id: step.id,
			label: step.label,
			index,
			agent: step.agent,
			status: step.status === "complete" ? "completed" : step.status === "paused" ? "interrupted" : step.status,
			...(step.sessionFile ? { sessionFile: step.sessionFile } : {}),
			...(step.activityState ? { activityState: step.activityState } : {}),
			...(step.lastActivityAt !== undefined ? { lastActivityAt: step.lastActivityAt } : {}),
			...(step.currentTool ? { currentTool: step.currentTool } : {}),
			...(step.currentToolStartedAt !== undefined ? { currentToolStartedAt: step.currentToolStartedAt } : {}),
			...(step.currentPath ? { currentPath: step.currentPath } : {}),
			...(step.turnCount !== undefined ? { turnCount: step.turnCount } : {}),
			...(step.toolCount !== undefined ? { toolCount: step.toolCount } : {}),
			...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
			...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
			...(step.error ? { error: step.error } : {}),
		})).filter((step) => Boolean(step.id)) } : {}),
	};
}

export function nestedArtifactEnv(rootRunId: string, parentRunId: string): Record<string, string> {
	return {
		PI_SUBAGENT_NESTED_ROOT_RUN_ID: rootRunId,
		PI_SUBAGENT_NESTED_PARENT_RUN_ID: parentRunId,
	};
}

export function isTopLevelAsyncDir(asyncDir: string): boolean {
	const resolved = path.resolve(asyncDir);
	return [ASYNC_DIR, LEGACY_ASYNC_DIR].some((root) => containedPath(root, resolved));
}

export function nestedResultsPath(rootRunId: string, id: string): string {
	assertSafeId("rootRunId", rootRunId);
	assertSafeId("id", id);
	return path.join(RESULTS_DIR, "nested", rootRunId, `${id}.json`);
}
