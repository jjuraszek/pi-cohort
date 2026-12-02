import { randomUUID, timingSafeEqual } from "node:crypto";
import { capturePiRuntime, parsePiRuntime, type PiRuntimeIdentity } from "../shared/pi-spawn.ts";
import { resolveProjectTrust, type ProjectTrust } from "../shared/project-trust.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getPackageDir, hasTrustRequiringProjectResources, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig, AgentScope } from "../../agents/agents.ts";
import { getArtifactsDir } from "../../shared/artifacts.ts";
import { ChainClarifyComponent, type ChainClarifyResult } from "./chain-clarify.ts";
import { parentModelFullId, toModelInfo, type ModelInfo } from "../../shared/model-info.ts";
import { deriveForwardedFlags } from "../shared/forward-flags.ts";
import { executeChain } from "./chain-execution.ts";
import { resolveExecutionAgentScope } from "../../agents/agent-scope.ts";
import { handleManagementAction } from "../../agents/agent-management.ts";
import { buildDoctorReport } from "../../extension/doctor.ts";
import { clearPendingForegroundControlNotices } from "../../extension/control-notices.ts";
import { POLL_INTERVAL_MS } from "../../shared/types.ts";
import { runSync } from "./execution.ts";
import { formatInterruptedCleanup } from "../../shared/formatters.ts";
import { recordSyncCost, renderGrandTotal, sumNestedCost } from "../../extension/grand-total.ts";
import { listUncredentialedProviders, resolveModelCandidate } from "../shared/model-fallback.ts";
import { aggregateParallelOutputs } from "../shared/parallel-utils.ts";
import { recordRun } from "../shared/run-history.ts";
import { validateAcceptanceInput } from "../shared/acceptance.ts";
import { childSettingsError, type ChildSettings } from "../shared/child-settings.ts";
import {
	buildChainInstructions,
	writeInitialProgressFile,
	getStepAgents,
	isParallelStep,
	isDynamicParallelStep,
	resolveStepBehavior,
	suppressProgressForReadOnlyTask,
	taskDisallowsFileUpdates,
	type ChainStep,
	type ResolvedStepBehavior,
	type SequentialStep,
	type StepOverrides,
} from "../../shared/settings.ts";
import { discoverAvailableSkills, normalizeSkillInput } from "../../agents/skills.ts";
import { executeAsyncChain, executeAsyncSingle, formatAsyncStartedMessage, isAsyncAvailable } from "../background/async-execution.ts";
import { createForkContextResolver } from "../../shared/fork-context.ts";
import { resolveCurrentSessionId, resolveSessionLabel } from "../../shared/session-identity.ts";
import { formatControlNoticeMessage, resolveControlConfig, shouldNotifyControlEvent } from "../shared/subagent-control.ts";
import { finalizeSingleOutput, injectSingleOutputInstruction, normalizeTopLevelOutput, resolveParallelTaskOutputPath, resolveSingleOutputPath, validateFileOnlyOutputMode } from "../shared/single-output.ts";
import { blockedLine } from "../shared/completion-guard.ts";
import { compactForegroundDetails, getSingleResultOutput, mapConcurrent, readStatus, resolveChildCwd } from "../../shared/utils.ts";
import { resolveSubagentResultStatus } from "../shared/result-children.ts";
import { buildRevivedAsyncTask, resolveAsyncResumeTarget } from "../background/async-resume.ts";
import { hasLiveNestedDescendants, createForegroundChild, updateForegroundChild, setForegroundBackend, projectNestedEvents, nestedResultsPath, createNestedRoute, readNestedControlResults, resolveInheritedNestedRouteFromEnv, resolveNestedAsyncDir, resolveNestedParentAddressFromEnv, updateForegroundNestedProjection, writeNestedControlRequest, writeNestedEvent, type NestedRunResolutionScope } from "../shared/nested-events.ts";
import { updateNestedStopInventory, resolveSubagentRunId, type ResolvedSubagentRunId, type ResolvedStopTarget } from "../background/run-id-resolver.ts";
import { formatNestedRunStatusLines } from "../shared/nested-render.ts";
import { inspectSubagentStatus } from "../background/run-status.ts";
import { applyForceTopLevelAsyncOverride } from "../background/top-level-async.ts";
import {
	cleanupWorktrees,
	createWorktrees,
	diffWorktrees,
	findWorktreeTaskCwdConflict,
	formatWorktreeDiffSummary,
	formatWorktreeTaskCwdConflict,
	type WorktreeSetup,
} from "../shared/worktree.ts";
import {
	type AgentProgress,
	type AcceptanceInput,
	type ArtifactConfig,
	type ArtifactPaths,
	type ControlConfig,
	type ControlEvent,
	type Details,
	type ExtensionConfig,
	type MaxOutputConfig,
	type NestedRouteInfo,
	type NestedRunSummary,
	type ResolvedControlConfig,
	type SingleResult,
	type SubagentRunMode,
	type SubagentState,
	DEFAULT_ARTIFACT_CONFIG,
	SUBAGENT_ACTIONS,
	SUBAGENT_CONTROL_EVENT,
	checkSubagentDepth,
	resolveTopLevelParallelConcurrency,
	resolveTopLevelParallelMaxTasks,
	resolveChildMaxSubagentDepth,
	resolveCurrentMaxSubagentDepth,
	wrapForkTask,
} from "../../shared/types.ts";

import { stopForegroundTarget, registerForegroundInterrupt, stoppedChildrenOnly, stoppingAncestor, requestAsyncStop } from "../shared/stop-control.ts";
const MUTATING_MANAGEMENT_ACTIONS = new Set(["create", "update", "delete"]);

interface TaskParam {
	label?: string;
	agent: string;
	task: string;
	cwd?: string;
	count?: number;
	output?: string | boolean;
	outputMode?: "inline" | "file-only";
	reads?: string[] | boolean;
	progress?: boolean;
	model?: string;
	settings?: ChildSettings;
	skill?: string | string[] | boolean;
	acceptance?: AcceptanceInput;
}

export interface SubagentParamsLike {
	action?: string;
	id?: string;
	runId?: string;
	dir?: string;
	index?: number;
	agent?: string;
	label?: string;
	task?: string;
	message?: string;
	chain?: ChainStep[];
	tasks?: TaskParam[];
	concurrency?: number;
	worktree?: boolean;
	context?: "fresh" | "fork";
	async?: boolean;
	clarify?: boolean;
	share?: boolean;
	control?: ControlConfig;
	sessionDir?: string;
	cwd?: string;
	maxOutput?: MaxOutputConfig;
	artifacts?: boolean;
	includeProgress?: boolean;
	model?: string;
	settings?: ChildSettings;
	skill?: string | string[] | boolean;
	output?: string | boolean;
	outputMode?: "inline" | "file-only";
	agentScope?: unknown;
	chainDir?: string;
	acceptance?: AcceptanceInput;
}

interface ExecutorDeps {
	captureRuntime?: () => PiRuntimeIdentity;
	pi: ExtensionAPI;
	state: SubagentState;
	resolveConfig: (cwd: string) => ExtensionConfig;
	tempArtifactsDir: string;
	getSubagentSessionRoot: (parentSessionFile: string | null) => string;
	expandTilde: (p: string) => string;
	discoverAgents: (cwd: string, scope: AgentScope) => { agents: AgentConfig[] };
	allowMutatingManagementActions?: boolean;
}

type CallExecutorDeps = ExecutorDeps & { config: ExtensionConfig; forwardedFlags: string[]; projectTrust: ProjectTrust | undefined; asyncByDefault: boolean };

interface ExecutionContextData {
	runtime: PiRuntimeIdentity;
	params: SubagentParamsLike;
	effectiveCwd: string;
	ctx: ExtensionContext;
	signal: AbortSignal;
	onUpdate?: (r: AgentToolResult<Details>) => void;
	agents: AgentConfig[];
	runId: string;
	shareEnabled: boolean;
	sessionRoot: string;
	sessionDirForIndex: (idx?: number) => string;
	sessionFileForIndex: (idx: number, cwd: string) => string | undefined;
	sessionFileHintForIndex: (idx: number, cwd: string) => string;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	backgroundRequestedWhileClarifying: boolean;
	effectiveAsync: boolean;
	controlConfig: ResolvedControlConfig;
	nestedRoute?: NestedRouteInfo;
}

function resolveRequestedCwd(runtimeCwd: string, requestedCwd: string | undefined): string {
	return requestedCwd ? path.resolve(runtimeCwd, requestedCwd) : runtimeCwd;
}

function getForegroundControl(state: SubagentState, runId: string | undefined) {
	if (runId) return state.foregroundControls.get(runId);
	if (state.lastForegroundControlId) {
		const latest = state.foregroundControls.get(state.lastForegroundControlId);
		if (latest) return latest;
	}
	let newest: (SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never) | undefined;
	for (const control of state.foregroundControls.values()) {
		if (!newest || control.updatedAt > newest.updatedAt) newest = control;
	}
	return newest;
}

function formatForegroundActivity(control: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never): string | undefined {
	const facts: string[] = [];
	if (control.currentTool && control.currentToolStartedAt) facts.push(`tool ${control.currentTool} for ${Math.floor(Math.max(0, Date.now() - control.currentToolStartedAt) / 1000)}s`);
	else if (control.currentTool) facts.push(`tool ${control.currentTool}`);
	if (control.currentPath) facts.push(`path ${control.currentPath}`);
	if (control.turnCount !== undefined) facts.push(`${control.turnCount} turns`);
	if (control.tokens !== undefined) facts.push(`${control.tokens} tokens`);
	if (control.toolCount !== undefined) facts.push(`${control.toolCount} tools`);
	if (!control.lastActivityAt) {
		if (control.currentActivityState === "needs_attention") return ["needs attention", ...facts].join(" | ");
		if (control.currentActivityState === "active_long_running") return ["active but long-running", ...facts].join(" | ");
		return facts.length ? facts.join(" | ") : undefined;
	}
	const seconds = Math.floor(Math.max(0, Date.now() - control.lastActivityAt) / 1000);
	if (control.currentActivityState === "needs_attention") return [`no activity for ${seconds}s`, ...facts].join(" | ");
	if (control.currentActivityState === "active_long_running") return [`active but long-running; last activity ${seconds}s ago`, ...facts].join(" | ");
	return [`active ${seconds}s ago`, ...facts].join(" | ");
}

function nestedResolutionScopeForExecutor(deps: CallExecutorDeps): NestedRunResolutionScope | undefined {
	if (deps.allowMutatingManagementActions !== false) return undefined;
	const route = resolveInheritedNestedRouteFromEnv();
	const address = route ? resolveNestedParentAddressFromEnv() : undefined;
	return {
		routes: route ? [route] : [],
		...(address ? { descendantOf: { parentRunId: address.parentRunId, ...(address.parentStepIndex !== undefined ? { parentStepIndex: address.parentStepIndex } : {}) } } : {}),
	};
}

function buildAsyncContext(ctx: ExtensionContext, deps: CallExecutorDeps, cwd: string, runtime: PiRuntimeIdentity) {
	return {
		runtime,
		pi: deps.pi,
		cwd,
		currentSessionId: deps.state.currentSessionId!,
		currentModelProvider: ctx.model?.provider,
		uncredentialedProviders: listUncredentialedProviders(ctx.modelRegistry),
		parentModel: parentModelFullId(ctx.model),
		parentThinking: ctx.thinkingLevel,
		parentSessionLabel: resolveSessionLabel(ctx.sessionManager),
		parentSessionId: ctx.sessionManager.getSessionId(),
		executionBackend: deps.config.executionBackend,
	};
}

function foregroundStatusResult(control: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never): AgentToolResult<Details> {
	let nestedWarning: string | undefined;
	try {
		if (control.nestedRoute) control.nestedChildren = projectNestedEvents(control.nestedRoute, { readOnlyLegacy: true }).children;
	} catch (error) {
		nestedWarning = `Nested status unavailable: ${error instanceof Error ? error.message : String(error)}`;
	}
	const activity = formatForegroundActivity(control);
	const lines = [
		`${control.runId.slice(0, 6)} ${control.mode} running`,
		`Run: ${control.runId}`,
		"State: running",
		`Mode: ${control.mode}`,
		control.currentAgent ? `Current: ${control.currentAgent}${control.currentIndex !== undefined ? ` step ${control.currentIndex + 1}` : ""}` : undefined,
		activity ? `Activity: ${activity}` : undefined,
	].filter((line): line is string => Boolean(line));
	for (const [id, child] of control.children) lines.push(`${id.slice(0, 6)} ${child.agent}${child.label ? ` - ${child.label}` : ""} ${child.state}`);
	lines.push(...formatNestedRunStatusLines(control.nestedChildren, { indent: "", commandHints: true, maxLines: 20 }));
	if (nestedWarning) lines.push(`Warning: ${nestedWarning}`);
	return { content: [{ type: "text", text: lines.join("\n") }], details: { mode: "management", results: [] } };
}

function rememberForegroundRun(state: SubagentState, input: { runtime: PiRuntimeIdentity; sessionRoot: string; runId: string; mode: "single" | "parallel" | "chain"; cwd: string; results: SingleResult[] }): void {
	state.foregroundRuns ??= new Map();
	const rememberedRun = {
		sessionRoot: input.sessionRoot,
		runtime: input.runtime,
		runId: input.runId,
		mode: input.mode,
		cwd: input.cwd,
		updatedAt: Date.now(),
		children: input.results.map((result, index) => ({
			id: result.id,
			label: result.label,
			agent: result.agent,
			index,
			status: resolveSubagentResultStatus({ exitCode: result.exitCode, interrupted: result.interrupted }),
			...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
		})),
	};
	state.foregroundRuns.set(input.runId, rememberedRun);
	while (state.foregroundRuns.size > 50) {
		const oldest = [...state.foregroundRuns.values()].sort((left, right) => left.updatedAt - right.updatedAt)[0];
		if (!oldest) break;
		state.foregroundRuns.delete(oldest.runId);
	}
}

function resolveForegroundResumeTarget(params: SubagentParamsLike, state: SubagentState): { runId: string; mode: "single" | "parallel" | "chain"; state: "complete"; agent: string; index: number; cwd: string; sessionFile: string; runtime: PiRuntimeIdentity; sessionRoot: string } | undefined {
	const requested = (params.id ?? params.runId)?.trim();
	if (!requested || !state.foregroundRuns?.size) return undefined;
	const direct = state.foregroundRuns.get(requested);
	const matches = direct ? [direct] : [...state.foregroundRuns.values()].filter((run) => run.runId.startsWith(requested));
	if (matches.length === 0) return undefined;
	if (matches.length > 1) throw new Error(`Ambiguous foreground run id prefix '${requested}' matched: ${matches.map((run) => run.runId).join(", ")}. Provide a longer id.`);
	const run = matches[0]!;
	if (run.children.length > 1 && params.index === undefined) throw new Error(`Foreground run '${run.runId}' has ${run.children.length} children. Provide index to choose one.`);
	const index = params.index ?? 0;
	if (!Number.isInteger(index)) throw new Error(`Foreground run '${run.runId}' index must be an integer.`);
	if (index < 0 || index >= run.children.length) throw new Error(`Foreground run '${run.runId}' has ${run.children.length} children. Index ${index} is out of range.`);
	const child = run.children[index]!;
	if (!child.sessionFile) throw new Error(`Foreground run '${run.runId}' child ${index} does not have a persisted session file to resume from.`);
	if (path.extname(child.sessionFile) !== ".jsonl") throw new Error(`Foreground run '${run.runId}' child ${index} session file must be a .jsonl file: ${child.sessionFile}`);
	const sessionFile = path.resolve(child.sessionFile);
	if (!fs.existsSync(sessionFile)) throw new Error(`Foreground run '${run.runId}' child ${index} session file does not exist: ${child.sessionFile}`);
	const runtime = parsePiRuntime(run.runtime, `Foreground run '${run.runId}'`);
	const stat = fs.lstatSync(sessionFile);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Foreground run '${run.runId}' session file is not a regular file: ${sessionFile}`);
	return { runId: run.runId, mode: run.mode, state: "complete", agent: child.agent, index, cwd: run.cwd, sessionFile: fs.realpathSync.native(sessionFile), runtime, sessionRoot: validateResumeSessionRoot((run as typeof run & { sessionRoot?: string }).sessionRoot ?? path.dirname(fs.realpathSync.native(sessionFile)), sessionFile, `Foreground run '${run.runId}'`) };
}

type AsyncResumeSourceTarget = ReturnType<typeof resolveAsyncResumeTarget> & { source: "async" };
type ForegroundResumeSourceTarget = NonNullable<ReturnType<typeof resolveForegroundResumeTarget>> & { kind: "revive"; source: "foreground" };
type NestedResumeSourceTarget = {
	kind: "revive";
	source: "nested";
	runtime: PiRuntimeIdentity;
	sessionRoot: string;
	runId: string;
	state: "complete" | "failed" | "paused";
	agent: string;
	index: number;
	cwd?: string;
	sessionFile: string;
};
type ResumeSourceTarget = AsyncResumeSourceTarget | ForegroundResumeSourceTarget | NestedResumeSourceTarget;

function isAsyncRunNotFound(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("Async run not found.");
}

function isResumeAmbiguity(error: unknown): boolean {
	return error instanceof Error && /Ambiguous .*run id prefix/.test(error.message);
}

function resumeTargetExact(target: { runId: string } | undefined, requested: string): boolean {
	return target?.runId === requested;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExactResumeError(error: unknown, source: "async" | "foreground", requested: string): boolean {
	if (!(error instanceof Error) || !requested) return false;
	return new RegExp(`\\b${source} run '${escapeRegExp(requested)}'`, "i").test(error.message);
}

function resolveResumeTarget(params: SubagentParamsLike, state: SubagentState): ResumeSourceTarget {
	const requested = (params.id ?? params.runId)?.trim() ?? "";
	let foregroundTarget: ForegroundResumeSourceTarget | undefined;
	let foregroundError: unknown;
	let asyncTarget: AsyncResumeSourceTarget | undefined;
	let asyncError: unknown;

	try {
		const target = resolveForegroundResumeTarget(params, state);
		if (target) foregroundTarget = { kind: "revive", source: "foreground", ...target };
	} catch (error) {
		foregroundError = error;
	}
	try {
		asyncTarget = { source: "async", ...resolveAsyncResumeTarget(params) };
	} catch (error) {
		asyncError = error;
	}

	if (foregroundTarget && asyncTarget) {
		const foregroundExact = resumeTargetExact(foregroundTarget, requested);
		const asyncExact = resumeTargetExact(asyncTarget, requested);
		if (foregroundExact && !asyncExact) return foregroundTarget;
		if (asyncExact && !foregroundExact) return asyncTarget;
		throw new Error(`Resume id '${requested}' is ambiguous between foreground run '${foregroundTarget.runId}' and async run '${asyncTarget.runId}'. Provide a full run id.`);
	}
	if (foregroundTarget) {
		if (isExactResumeError(asyncError, "async", requested)) throw asyncError;
		if (isResumeAmbiguity(asyncError) && !resumeTargetExact(foregroundTarget, requested)) throw asyncError;
		return foregroundTarget;
	}
	if (asyncTarget) {
		if (isExactResumeError(foregroundError, "foreground", requested)) throw foregroundError;
		if (isResumeAmbiguity(foregroundError) && !resumeTargetExact(asyncTarget, requested)) throw foregroundError;
		return asyncTarget;
	}
	if (foregroundError && !isAsyncRunNotFound(asyncError)) throw foregroundError;
	if (foregroundError) throw foregroundError;
	if (asyncError) throw asyncError;
	throw new Error("Run not found. Provide id or runId.");
}

function getAsyncInterruptTarget(state: SubagentState, runId: string | undefined): { asyncId: string; asyncDir: string } | undefined {
	if (runId) {
		const direct = state.asyncJobs.get(runId);
		if (direct) return { asyncId: direct.asyncId, asyncDir: direct.asyncDir };
	}
	let newest: { asyncId: string; asyncDir: string; updatedAt: number } | undefined;
	for (const job of state.asyncJobs.values()) {
		if (job.status !== "running") continue;
		if (!newest || (job.updatedAt ?? 0) > newest.updatedAt) {
			newest = { asyncId: job.asyncId, asyncDir: job.asyncDir, updatedAt: job.updatedAt ?? 0 };
		}
	}
	return newest ? { asyncId: newest.asyncId, asyncDir: newest.asyncDir } : undefined;
}

function emitControlNotification(input: {
	pi: ExtensionAPI;
	controlConfig: ResolvedControlConfig;
	event: ControlEvent;
}): void {
	if (!shouldNotifyControlEvent(input.controlConfig, input.event)) return;
	const payload = {
		event: input.event,
		source: "foreground" as const,
		noticeText: formatControlNoticeMessage(input.event),
	};
	if (input.controlConfig.notifyChannels.includes("event")) {
		input.pi.events.emit(SUBAGENT_CONTROL_EVENT, payload);
	}
}

function interruptAsyncRun(state: SubagentState, asyncDir: string, runId: string, targetId: string): AgentToolResult<Details> {
	requestAsyncStop(asyncDir, targetId);
	const tracked = state.asyncJobs.get(runId);
	if (tracked) {
		tracked.activityState = undefined;
		tracked.updatedAt = Date.now();
	}
	return { content: [{ type: "text", text: `Interrupt requested for ${targetId === runId ? "async run" : "child"} ${targetId}.` }], details: { mode: "management", results: [] } };
}

function nestedRunSessionFile(run: NestedRunSummary): string | undefined {
	return run.sessionFile ?? (run.steps?.length === 1 ? run.steps[0]?.sessionFile : undefined);
}

function nestedRunAgent(run: NestedRunSummary): string | undefined {
	return run.agent ?? run.agents?.[0] ?? (run.steps?.length === 1 ? run.steps[0]?.agent : undefined);
}

function pathWithin(base: string, candidate: string): boolean {
	const resolvedBase = path.resolve(base);
	const resolvedCandidate = path.resolve(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function validateNestedSessionFile(run: NestedRunSummary, trustedSessionRoots: string[], route: NestedRouteInfo): string {
	const sessionFile = nestedRunSessionFile(run);
	if (!sessionFile) throw new Error(`Nested run '${run.id}' does not have a persisted session file to resume from.`);
	if (path.extname(sessionFile) !== ".jsonl") throw new Error(`Nested run '${run.id}' session file must be a .jsonl file: ${sessionFile}`);
	const resolved = path.resolve(sessionFile);
	if (!path.isAbsolute(sessionFile)) throw new Error(`Nested run '${run.id}' session file must be absolute: ${sessionFile}`);
	if (!fs.existsSync(resolved)) throw new Error(`Nested run '${run.id}' session file does not exist: ${sessionFile}`);
	const stat = fs.lstatSync(resolved);
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Nested run '${run.id}' session file is not a regular file: ${sessionFile}`);
	const realSessionFile = fs.realpathSync(resolved);
	if (run.runtime !== undefined || run.sessionRoot !== undefined) {
		if (!run.sessionRoot || !path.isAbsolute(run.sessionRoot)) throw new Error(`Nested run '${run.id}' has no absolute original session root.`);
		const root = fs.realpathSync.native(run.sessionRoot);
		if (root !== run.sessionRoot || !fs.statSync(root).isDirectory() || !pathWithin(root, realSessionFile)) throw new Error(`Nested run '${run.id}' session file is outside its stamped session root.`);
		const recorded = Buffer.from(run.capabilityToken ?? "");
		const expected = Buffer.from(route.capabilityToken);
		if (!recorded.length || recorded.length !== expected.length || !timingSafeEqual(recorded, expected)) throw new Error(`Nested run '${run.id}' capability does not match its route.`);
		return realSessionFile;
	}
	const trustedRoots = trustedSessionRoots
		.filter((root) => fs.existsSync(root))
		.map((root) => fs.realpathSync(root));
	if (!trustedRoots.some((root) => pathWithin(root, realSessionFile))) {
		throw new Error(`Nested run '${run.id}' session file is outside trusted nested session roots: ${sessionFile}`);
	}
	if (!realSessionFile.split(path.sep).includes(run.id)) {
		throw new Error(`Nested run '${run.id}' session file is not under that nested run's session directory: ${sessionFile}`);
	}
	return realSessionFile;
}

function resolveNestedResumeTarget(match: ResolvedSubagentRunId & { kind: "nested" }, trustedSessionRoots: string[], index: SubagentParamsLike["index"]): NestedResumeSourceTarget {
	const run = match.match.run;
	const agent = nestedRunAgent(run);
	if (!agent) throw new Error(`Could not determine child agent for nested run '${run.id}'.`);
	const state = run.state === "complete" || run.state === "failed" || run.state === "paused" ? run.state : "failed";
	const asyncDir = resolveNestedAsyncDir(match.match.rootRunId, run);
	const authoritative = asyncDir ? resolveAsyncResumeTarget({ dir: asyncDir, id: run.id, index }, {
		asyncDirRoot: path.dirname(asyncDir),
		resultsDir: path.dirname(nestedResultsPath(match.match.rootRunId, run.id)),
	}) : undefined;
	if (!authoritative && (run.state === "running" || run.state === "queued")) throw new Error(`Nested run '${run.id}' is live; route the follow-up to the owner process instead.`);
	const sessionFile = validateNestedSessionFile(
		authoritative ? { ...run, sessionFile: authoritative.sessionFile } : run,
		trustedSessionRoots,
		match.match.route,
	);
	return {
		kind: "revive",
		source: "nested",
		runId: run.id,
		runtime: authoritative?.runtime ?? parsePiRuntime(run.runtime, `Nested run '${run.id}'`),
		sessionRoot: run.sessionRoot!,
		state: authoritative?.state ?? state,
		agent: authoritative?.agent ?? agent,
		index: authoritative?.index ?? 0,
		cwd: authoritative?.cwd ?? (asyncDir ? path.dirname(asyncDir) : undefined),
		sessionFile,
	};
}

async function waitForNestedControlResult(target: ResolvedSubagentRunId & { kind: "nested" }, requestId: string, targetId: string, timeoutMs = 1_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const result = readNestedControlResults(target.match.route).find((candidate) => candidate.requestId === requestId && candidate.targetId === targetId);
		if (result) return result;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return undefined;
}

async function sendNestedControlRequest(target: ResolvedSubagentRunId & { kind: "nested" }, action: "interrupt" | "resume", message?: string, targetId = target.id) {
	const requestId = randomUUID();
	const requestPath = writeNestedControlRequest(target.match.route, { ts: Date.now(), requestId, targetId, action, ...(message ? { message } : {}) });
	try { return await waitForNestedControlResult(target, requestId, targetId); }
	finally { try { fs.unlinkSync(requestPath); } catch {} }
}

async function interruptNestedRun(target: ResolvedSubagentRunId & { kind: "nested" }, targetId: string): Promise<AgentToolResult<Details>> {
	const result = await sendNestedControlRequest(target, "interrupt", undefined, targetId);
	if (result) return { content: [{ type: "text", text: result.message }], isError: result.ok ? undefined : true, details: { mode: "management", results: [] } };
	return { content: [{ type: "text", text: `The owner of ${targetId.slice(0, 6)} did not confirm the stop within 1000 ms; the stop may still take effect.` }], isError: true, details: { mode: "management", results: [] } };
}

async function resumeLiveNestedRun(input: { target: ResolvedSubagentRunId & { kind: "nested" }; message: string }): Promise<AgentToolResult<Details>> {
	const run = input.target.match.run;
	const result = await sendNestedControlRequest(input.target, "resume", input.message);
	if (result) return { content: [{ type: "text", text: result.message }], isError: result.ok ? undefined : true, details: { mode: "management", results: [] } };
	return { content: [{ type: "text", text: `Nested run ${run.id} appears live but its owner route is not reachable. Wait for completion, then retry action='resume'.` }], isError: true, details: { mode: "management", results: [] } };
}

function validateResumeSessionRoot(value: unknown, sessionFile: string | undefined, source: string): string {
	if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error(`${source}: original session root was not recorded; a new run is required`);
	const root = fs.realpathSync.native(value);
	if (root !== value || !fs.statSync(root).isDirectory()) throw new Error(`${source}: original session root must be a canonical directory`);
	if (sessionFile && !pathWithin(root, fs.realpathSync.native(sessionFile))) throw new Error(`${source}: session file is outside its original session root`);
	return root;
}

async function resumeAsyncRun(input: {
	params: SubagentParamsLike;
	requestCwd: string;
	ctx: ExtensionContext;
	deps: CallExecutorDeps;
}): Promise<AgentToolResult<Details>> {
	const followUp = (input.params.message ?? input.params.task ?? "").trim();
	if (!followUp) {
		return {
			content: [{ type: "text", text: "action='resume' requires message." }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	let target: ResumeSourceTarget;
	const parentSessionFile = input.ctx.sessionManager.getSessionFile() ?? null;
	try {
		const requestedId = input.params.id ?? input.params.runId;
		const resolved = requestedId ? resolveSubagentRunId(requestedId, { state: input.deps.state, nested: nestedResolutionScopeForExecutor(input.deps) }) : undefined;
		if (resolved?.kind === "nested") {
			if (!resolveNestedAsyncDir(resolved.match.rootRunId, resolved.match.run) && (resolved.match.run.state === "running" || resolved.match.run.state === "queued")) {
				return resumeLiveNestedRun({ target: resolved, message: followUp });
			}
			const trustedSessionRoots = [
				...(input.deps.config.defaultSessionDir ? [path.resolve(input.deps.expandTilde(input.deps.config.defaultSessionDir))] : []),
				...(parentSessionFile ? [input.deps.getSubagentSessionRoot(parentSessionFile)] : []),
			];
			target = resolveNestedResumeTarget(resolved, trustedSessionRoots, input.params.index);
		} else {
			target = resolveResumeTarget(input.params, input.deps.state);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { content: [{ type: "text", text: message }], isError: true, details: { mode: "management", results: [] } };
	}



	const { blocked, depth, maxDepth } = checkSubagentDepth(input.deps.config.maxSubagentDepth);
	if (blocked) {
		return {
			content: [{ type: "text", text: `Nested subagent resume blocked (depth=${depth}, max=${maxDepth}). Complete the follow-up directly instead.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	input.deps.state.currentSessionId = resolveCurrentSessionId(input.ctx.sessionManager);
	const effectiveCwd = target.cwd ?? input.requestCwd;
	const unitConfig = effectiveCwd === input.requestCwd ? input.deps.config : input.deps.resolveConfig(effectiveCwd);
	const scope: AgentScope = resolveExecutionAgentScope(input.params.agentScope);
	const discoveredAgents = input.deps.discoverAgents(effectiveCwd, scope).agents;
	const agentConfig = discoveredAgents.find((agent) => agent.name === target.agent);
	if (!agentConfig) {
		return {
			content: [{ type: "text", text: `Unknown agent for resume: ${target.agent}` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}

	const runId = randomUUID();
	const recordedRoot = target.sessionRoot ?? (target.source === "async" && target.sessionFile
		? path.dirname(fs.realpathSync.native(target.sessionFile))
		: undefined);
	const originalRoot = validateResumeSessionRoot(recordedRoot, target.sessionFile, `Run '${target.runId}'`);
	const artifactConfig: ArtifactConfig = { ...DEFAULT_ARTIFACT_CONFIG, enabled: input.params.artifacts !== false };
	const availableModels = input.ctx.modelRegistry.getAvailable().map(toModelInfo);
	const result = executeAsyncSingle(runId, {
		agent: target.agent,
		task: buildRevivedAsyncTask(target, followUp),
		agentConfig,
		ctx: { ...buildAsyncContext(input.ctx, input.deps, input.requestCwd, target.runtime), executionBackend: unitConfig.executionBackend },
		cwd: effectiveCwd,
		maxOutput: input.params.maxOutput,
		artifactsDir: input.deps.tempArtifactsDir,
		artifactConfig,
		shareEnabled: input.params.share === true,
		sessionRoot: input.params.sessionDir
			? path.resolve(input.deps.expandTilde(input.params.sessionDir))
			: input.deps.config.defaultSessionDir
				? path.resolve(input.deps.expandTilde(input.deps.config.defaultSessionDir))
				: input.deps.getSubagentSessionRoot(parentSessionFile),
		originSessionRoot: originalRoot,
		sessionFile: target.sessionFile,
		maxSubagentDepth: resolveCurrentMaxSubagentDepth(input.deps.config.maxSubagentDepth),
		worktreeSetupHook: unitConfig.worktreeSetupHook,
		worktreeSetupHookTimeoutMs: unitConfig.worktreeSetupHookTimeoutMs,
		worktreeTeardownHook: unitConfig.worktreeTeardownHook,
		worktreeTeardownHookTimeoutMs: unitConfig.worktreeTeardownHookTimeoutMs,
		controlConfig: resolveControlConfig(input.deps.config.control, input.params.control),
		availableModels,
		forwardedFlags: input.deps.forwardedFlags,
		projectTrust: input.deps.projectTrust,
	});
	if (result.isError) return result;

	const revivedId = result.details.asyncId ?? runId;
	const sourceLabel = target.source;
	const lines = [
		`Revived ${sourceLabel} subagent from ${target.runId}.`,
		`Revived run: ${revivedId}`,
		`Agent: ${target.agent}`,
		`Session: ${target.sessionFile}`,
		result.details.asyncDir ? `Async dir: ${result.details.asyncDir}` : undefined,
		`Status if needed: subagent({ action: "status", id: "${revivedId}" })`,
	].filter((line): line is string => Boolean(line));
	return { content: [{ type: "text", text: formatAsyncStartedMessage(lines.join("\n")) }], details: result.details };
}

function createForegroundControlNotifier(data: Pick<ExecutionContextData, "controlConfig">, deps: Pick<ExecutorDeps, "pi">): (event: ControlEvent) => void {
	return (event) => emitControlNotification({ pi: deps.pi, controlConfig: data.controlConfig, event });
}

function validateExecutionInput(
	params: SubagentParamsLike,
	agents: AgentConfig[],
	hasChain: boolean,
	hasTasks: boolean,
	hasSingle: boolean,
	allowClarifyTaskPrompt: boolean,
): AgentToolResult<Details> | null {
	if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) {
		return {
			content: [
				{
					type: "text",
					text: `Provide exactly one mode. Agents: ${agents.map((a) => a.name).join(", ") || "none"}`,
				},
			],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	if (hasSingle && params.agent && !agents.find((agent) => agent.name === params.agent)) {
		return {
			content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}

	if (hasTasks && params.tasks) {
		for (let i = 0; i < params.tasks.length; i++) {
			const task = params.tasks[i]!;
			if (!agents.find((agent) => agent.name === task.agent)) {
				return {
					content: [{ type: "text", text: `Unknown agent: ${task.agent} (task ${i + 1})` }],
					isError: true,
					details: { mode: "parallel" as const, results: [] },
				};
			}
		}
	}

	if (hasChain && params.chain) {
		if (params.chain.length === 0) {
			return {
				content: [{ type: "text", text: "Chain must have at least one step" }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		const firstStep = params.chain[0] as ChainStep;
		if (isParallelStep(firstStep)) {
			const missingTaskIndex = firstStep.parallel.findIndex((t) => !t.task);
			if (missingTaskIndex !== -1) {
				return {
					content: [{ type: "text", text: `First parallel step: task ${missingTaskIndex + 1} must have a task (no previous output to reference)` }],
					isError: true,
					details: { mode: "chain" as const, results: [] },
				};
			}
		} else if (isDynamicParallelStep(firstStep)) {
			return {
				content: [{ type: "text", text: "First step in chain cannot be dynamic fanout; expand.from requires a prior structured named output" }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		} else if (!(firstStep as SequentialStep).task && !params.task && !allowClarifyTaskPrompt) {
			return {
				content: [{ type: "text", text: "First step in chain must have a task" }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		for (let i = 0; i < params.chain.length; i++) {
			const step = params.chain[i] as ChainStep;
			const stepAgents = getStepAgents(step);
			for (const agentName of stepAgents) {
				if (!agents.find((a) => a.name === agentName)) {
					return {
						content: [{ type: "text", text: `Unknown agent: ${agentName} (step ${i + 1})` }],
						isError: true,
						details: { mode: "chain" as const, results: [] },
					};
				}
			}
			if (isParallelStep(step) && step.parallel.length === 0) {
				return {
					content: [{ type: "text", text: `Parallel step ${i + 1} must have at least one task` }],
					isError: true,
					details: { mode: "chain" as const, results: [] },
				};
			}
		}
	}

	// Nested acceptance sites only carry a compact stub in the tool schema (see
	// AcceptanceOverrideStub in extension/schemas.ts); this is the deep-validation boundary.
	const acceptanceErrors: string[] = [
		...validateAcceptanceInput(params.acceptance, "acceptance"),
	];
	for (const [i, task] of (params.tasks ?? []).entries()) {
		acceptanceErrors.push(...validateAcceptanceInput(task.acceptance, `tasks[${i}].acceptance`));
	}
	for (const [i, rawStep] of (params.chain ?? []).entries()) {
		const step = rawStep as ChainStep;
		acceptanceErrors.push(...validateAcceptanceInput((rawStep as { acceptance?: unknown }).acceptance, `chain[${i}].acceptance`));
		if (isParallelStep(step)) {
			for (const [j, member] of step.parallel.entries()) {
				acceptanceErrors.push(...validateAcceptanceInput(member.acceptance, `chain[${i}].parallel[${j}].acceptance`));
			}
		} else if (isDynamicParallelStep(step)) {
			acceptanceErrors.push(...validateAcceptanceInput(step.parallel.acceptance, `chain[${i}].parallel.acceptance`));
		}
	}
	if (acceptanceErrors.length > 0) {
		return {
			content: [{ type: "text", text: `Invalid acceptance input:\n${acceptanceErrors.map((error) => `- ${error}`).join("\n")}` }],
			isError: true,
			details: { mode: hasChain ? "chain" as const : hasTasks ? "parallel" as const : "single" as const, results: [] },
		};
	}

	const settingsErrors = [
		childSettingsError(params.settings, "settings"),
		...(params.tasks ?? []).map((task, i) => childSettingsError(task.settings, `tasks[${i}].settings`)),
		...(params.chain ?? []).flatMap((rawStep, i) => {
			const step = rawStep as ChainStep;
			if (isParallelStep(step)) return step.parallel.map((member, j) => childSettingsError(member.settings, `chain[${i}].parallel[${j}].settings`));
			if (isDynamicParallelStep(step)) return [childSettingsError(step.parallel.settings, `chain[${i}].parallel.settings`)];
			return [childSettingsError(step.settings, `chain[${i}].settings`)];
		}),
	].filter((error): error is string => error !== undefined);
	if (settingsErrors.length > 0) {
		return {
			content: [{ type: "text", text: `Invalid settings override:\n${settingsErrors.map((error) => `- ${error}`).join("\n")}` }],
			isError: true,
			details: { mode: hasChain ? "chain" as const : hasTasks ? "parallel" as const : "single" as const, results: [] },
		};
	}

	return null;
}

function getRequestedModeLabel(params: SubagentParamsLike): Details["mode"] {
	if ((params.chain?.length ?? 0) > 0) return "chain";
	if ((params.tasks?.length ?? 0) > 0) return "parallel";
	if (params.agent) return "single";
	return "single";
}

function applyAgentDefaultContext(params: SubagentParamsLike, agents: AgentConfig[]): SubagentParamsLike {
	if (params.context !== undefined) return params;
	const byName = new Map(agents.map((agent) => [agent.name, agent]));
	const names: string[] = [];
	if (params.agent) names.push(params.agent);
	for (const task of params.tasks ?? []) names.push(task.agent);
	for (const step of params.chain ?? []) names.push(...getStepAgents(step));
	return names.some((name) => byName.get(name)?.defaultContext === "fork")
		? { ...params, context: "fork" }
		: params;
}

function buildRequestedModeError(params: SubagentParamsLike, message: string): AgentToolResult<Details> {
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}

function expandTopLevelTaskCounts(tasks: TaskParam[]): { tasks?: TaskParam[]; error?: string } {
	const expanded: TaskParam[] = [];
	for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
		const task = tasks[taskIndex]!;
		const rawCount = (task as TaskParam & { count?: unknown }).count;
		if (rawCount !== undefined && (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 1)) {
			return { error: `tasks[${taskIndex}].count must be an integer >= 1` };
		}
		const { count, ...concreteTask } = task;
		for (let repeat = 0; repeat < (rawCount ?? 1); repeat++) {
			expanded.push({ ...concreteTask });
		}
	}
	return { tasks: expanded };
}

function expandChainParallelCounts(chain: ChainStep[]): { chain?: ChainStep[]; error?: string } {
	const expandedChain: ChainStep[] = [];
	for (let stepIndex = 0; stepIndex < chain.length; stepIndex++) {
		const step = chain[stepIndex]!;
		if (!isParallelStep(step)) {
			expandedChain.push(step);
			continue;
		}
		const expandedParallel = [];
		for (let taskIndex = 0; taskIndex < step.parallel.length; taskIndex++) {
			const task = step.parallel[taskIndex]!;
			const rawCount = (task as typeof task & { count?: unknown }).count;
			if (rawCount !== undefined && (typeof rawCount !== "number" || !Number.isInteger(rawCount) || rawCount < 1)) {
				return { error: `chain[${stepIndex}].parallel[${taskIndex}].count must be an integer >= 1` };
			}
			const { count, ...concreteTask } = task;
			for (let repeat = 0; repeat < (rawCount ?? 1); repeat++) {
				expandedParallel.push({ ...concreteTask });
			}
		}
		expandedChain.push({ ...step, parallel: expandedParallel });
	}
	return { chain: expandedChain };
}

function normalizeRepeatedParallelCounts(params: SubagentParamsLike): { params?: SubagentParamsLike; error?: AgentToolResult<Details> } {
	if (params.tasks?.length) {
		const expandedTasks = expandTopLevelTaskCounts(params.tasks);
		if (expandedTasks.error) {
			return { error: buildRequestedModeError(params, expandedTasks.error) };
		}
		return { params: { ...params, tasks: expandedTasks.tasks } };
	}
	if (params.chain) {
		const expandedChain = expandChainParallelCounts(params.chain);
		if (expandedChain.error) {
			return { error: buildRequestedModeError(params, expandedChain.error) };
		}
		return { params: { ...params, chain: expandedChain.chain } };
	}
	return { params };
}

function applyModelInheritance(params: SubagentParamsLike): SubagentParamsLike {
	const hasModel = (model: unknown): model is string => typeof model === "string" && model.length > 0;
	const isObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
	const inherit = <T extends { model?: string }>(child: T, model: string | undefined): T =>
		hasModel(model) && isObject(child) && !hasModel(child.model)
			? { ...child, model }
			: child;
	if (params.tasks?.length && hasModel(params.model)) {
		return { ...params, tasks: params.tasks.map((task) => inherit(task, params.model)) };
	}
	if (!params.chain) return params;
	const chain = params.chain.map((step) => {
		if (!isObject(step)) return step;
		if (!("parallel" in step)) return inherit(step, params.model);
		const { model, ...group } = step;
		const inherited = hasModel(model) ? model : params.model;
		if (isParallelStep(group)) return { ...group, parallel: group.parallel.map((task) => inherit(task, inherited)) };
		if (isDynamicParallelStep(group) && isObject(group.parallel)) return { ...group, parallel: inherit(group.parallel, inherited) };
		return step;
	});
	return { ...params, chain };
}

function withForkContext(
	result: AgentToolResult<Details>,
	context: SubagentParamsLike["context"],
): AgentToolResult<Details> {
	if (context !== "fork" || !result.details) return result;
	return {
		...result,
		details: {
			...result.details,
			context: "fork",
		},
	};
}

function toExecutionErrorResult(params: SubagentParamsLike, error: unknown): AgentToolResult<Details> {
	const message = error instanceof Error ? error.message : String(error);
	return withForkContext(
		{
			content: [{ type: "text", text: message }],
			isError: true,
			details: { mode: getRequestedModeLabel(params), results: [] },
		},
		params.context,
	);
}

function collectChainSessionFiles(
	chain: ChainStep[],
	sessionFileForIndex: (idx?: number) => string | undefined,
): (string | undefined)[] {
	const sessionFiles: (string | undefined)[] = [];
	let flatIndex = 0;
	for (const step of chain) {
		if (isParallelStep(step)) {
			for (let i = 0; i < step.parallel.length; i++) {
				sessionFiles.push(sessionFileForIndex(flatIndex));
				flatIndex++;
			}
			continue;
		}
		if (isDynamicParallelStep(step)) continue;
		sessionFiles.push(sessionFileForIndex(flatIndex));
		flatIndex++;
	}
	return sessionFiles;
}

function wrapChainTasksForFork(chain: ChainStep[], context: SubagentParamsLike["context"]): ChainStep[] {
	if (context !== "fork") return chain;
	return chain.map((step, stepIndex) => {
		if (isParallelStep(step)) {
			return {
				...step,
				parallel: step.parallel.map((task) => ({
					...task,
					task: wrapForkTask(task.task ?? "{previous}"),
				})),
			};
		}
		if (isDynamicParallelStep(step)) {
			return {
				...step,
				parallel: {
					...step.parallel,
					task: wrapForkTask(step.parallel.task ?? "{previous}"),
				},
			};
		}
		const sequential = step as SequentialStep;
		return {
			...sequential,
			task: wrapForkTask(sequential.task ?? (stepIndex === 0 ? "{task}" : "{previous}")),
		};
	});
}

function runAsyncPath(data: ExecutionContextData, deps: CallExecutorDeps): AgentToolResult<Details> | null {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		shareEnabled,
		sessionRoot,
		sessionFileForIndex,
		artifactConfig,
		artifactsDir,
		effectiveAsync,
		controlConfig,
		nestedRoute,
	} = data;
	const hasChain = (params.chain?.length ?? 0) > 0;
	const hasTasks = (params.tasks?.length ?? 0) > 0;
	const hasSingle = !hasChain && !hasTasks && Boolean(params.agent);
	if (!effectiveAsync) return null;

	if (hasChain && params.chain) {
		const chainWorktreeTaskCwdError = buildChainWorktreeTaskCwdError(params.chain as ChainStep[], effectiveCwd);
		if (chainWorktreeTaskCwdError) {
			return {
				content: [{ type: "text", text: chainWorktreeTaskCwdError }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
	}

	if (hasTasks && params.tasks) {
		const maxParallelTasks = resolveTopLevelParallelMaxTasks(deps.config.parallel?.maxTasks);
		if (params.tasks.length > maxParallelTasks) {
			return buildParallelModeError(`Max ${maxParallelTasks} tasks`);
		}
		if (params.worktree) {
			const worktreeTaskCwdError = buildParallelWorktreeTaskCwdError(params.tasks, effectiveCwd);
			if (worktreeTaskCwdError) return buildParallelModeError(worktreeTaskCwdError);
		}
	}

	if (!isAsyncAvailable(data.runtime)) {
		return {
			content: [{ type: "text", text: `Cannot resolve jiti from selected Pi installation ${data.runtime.piPackageRoot}` }],
			isError: true,
			details: { mode: "single" as const, results: [] },
		};
	}
	const id = randomUUID();
	const asyncCtx = buildAsyncContext(ctx, deps, ctx.cwd, data.runtime);
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const currentProvider = ctx.model?.provider;

	if (hasTasks && params.tasks) {
		const agentConfigs = params.tasks.map((task) => agents.find((agent) => agent.name === task.agent));
		const modelOverrides = params.tasks.map((task, index) =>
			resolveModelCandidate(task.model ?? agentConfigs[index]?.model, availableModels, currentProvider),
		);
		const skillOverrides = params.tasks.map((task) => normalizeSkillInput(task.skill));
		const parallelTasks = params.tasks.map((task, index) => ({
			agent: task.agent,
			label: task.label,
			task: params.context === "fork" ? wrapForkTask(task.task) : task.task,
			cwd: task.cwd,
			...(modelOverrides[index] ? { model: modelOverrides[index] } : {}),
			...(skillOverrides[index] !== undefined ? { skill: skillOverrides[index] } : {}),
			output: normalizeTopLevelOutput(task.output, agentConfigs[index]?.output),
			...(task.outputMode !== undefined ? { outputMode: task.outputMode } : {}),
			...(task.reads !== undefined && task.reads !== true ? { reads: task.reads } : {}),
			progress: task.progress ?? false,
			...(task.settings !== undefined ? { settings: task.settings } : {}),
			...(task.acceptance !== undefined ? { acceptance: task.acceptance } : {}),
		}));
		return executeAsyncChain(id, {
			chain: [{
				parallel: parallelTasks,
				concurrency: resolveTopLevelParallelConcurrency(params.concurrency, deps.config.parallel?.concurrency),
				worktree: params.worktree,
			}],
			resultMode: "parallel",
			agents,
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			shareEnabled,
			sessionRoot,
			chainSkills: [],
			originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
			sessionFilesByFlatIndex: params.tasks.map((_, index) => sessionFileForIndex(index, effectiveCwd)),
			maxSubagentDepth: currentMaxSubagentDepth,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeTeardownHook: deps.config.worktreeTeardownHook,
			worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
			controlConfig,
			nestedRoute,
			forwardedFlags: deps.forwardedFlags,
			projectTrust: deps.projectTrust,
		});
	}

	if (hasChain && params.chain) {
		const normalized = normalizeSkillInput(params.skill);
		const chainSkills = normalized === false ? [] : (normalized ?? []);
		const chain = wrapChainTasksForFork(params.chain as ChainStep[], params.context);
		return executeAsyncChain(id, {
			chain,
			task: params.task,
			agents,
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			shareEnabled,
			sessionRoot,
			chainSkills,
			originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
			sessionFilesByFlatIndex: collectChainSessionFiles(chain, (index) => sessionFileForIndex(index, effectiveCwd)),
			dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
			maxSubagentDepth: currentMaxSubagentDepth,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeTeardownHook: deps.config.worktreeTeardownHook,
			worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
			controlConfig,
			nestedRoute,
			forwardedFlags: deps.forwardedFlags,
			projectTrust: deps.projectTrust,
		});
	}

	if (hasSingle) {
		const a = agents.find((x) => x.name === params.agent);
		if (!a) {
			return {
				content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
				isError: true,
				details: { mode: "single" as const, results: [] },
			};
		}
		const effectiveOutput = normalizeTopLevelOutput(params.output, a.output);
		const effectiveOutputMode = params.outputMode ?? "inline";
		const normalizedSkills = normalizeSkillInput(params.skill);
		const skills = normalizedSkills === false ? [] : normalizedSkills;
		const maxSubagentDepth = resolveChildMaxSubagentDepth(currentMaxSubagentDepth, a.maxSubagentDepth);
		const modelOverride = resolveModelCandidate((params.model as string | undefined) ?? a.model, availableModels, currentProvider);
		return executeAsyncSingle(id, {
			label: params.label,
			agent: params.agent!,
			task: params.context === "fork" ? wrapForkTask(params.task ?? "") : (params.task ?? ""),
			agentConfig: a,
			ctx: asyncCtx,
			availableModels,
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			shareEnabled,
			sessionRoot,
			originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
			sessionFile: sessionFileForIndex(0, effectiveCwd),
			skills,
			output: effectiveOutput,
			outputMode: effectiveOutputMode,
			modelOverride,
			settings: params.settings,
			maxSubagentDepth,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeTeardownHook: deps.config.worktreeTeardownHook,
			worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
			controlConfig,
			nestedRoute,
			acceptance: params.acceptance,
			forwardedFlags: deps.forwardedFlags,
			projectTrust: deps.projectTrust,
		});
	}

	return null;
}

async function runChainPath(data: ExecutionContextData, deps: CallExecutorDeps): Promise<AgentToolResult<Details>> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		shareEnabled,
		sessionDirForIndex,
		sessionFileForIndex,
		artifactsDir,
		artifactConfig,
		onUpdate,
		sessionRoot,
		controlConfig,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const foregroundControl = deps.state.foregroundControls.get(runId);
	const normalized = normalizeSkillInput(params.skill);
	const chainSkills = normalized === false ? [] : (normalized ?? []);
	const chain = wrapChainTasksForFork(params.chain as ChainStep[], params.context);
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const chainResult = await executeChain({
		runtime: data.runtime,
		chain,
		task: params.task,
		agents,
		ctx,
		signal,
		runId,
		cwd: effectiveCwd,
		shareEnabled,
		sessionDirForIndex,
		sessionFileForIndex: data.sessionFileHintForIndex,
		artifactsDir,
		artifactConfig,
		includeProgress: params.includeProgress,
		clarify: params.clarify,
		onUpdate,
		onControlEvent,
		controlConfig,
		foregroundControl,
		nestedRoute: foregroundControl?.nestedRoute,
		chainSkills,
		chainDir: params.chainDir,
		resolveConfig: deps.resolveConfig,
		dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
		maxSubagentDepth: currentMaxSubagentDepth,
		worktreeSetupHook: deps.config.worktreeSetupHook,
		worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
		worktreeTeardownHook: deps.config.worktreeTeardownHook,
		worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
		forwardedFlags: deps.forwardedFlags,
		projectTrust: deps.projectTrust,
	});

	if (chainResult.requestedAsync) {
		if (!isAsyncAvailable(data.runtime)) {
			return {
				content: [{ type: "text", text: `Cannot resolve jiti from selected Pi installation ${data.runtime.piPackageRoot}` }],
				isError: true,
				details: { mode: "chain" as const, results: [] },
			};
		}
		const id = randomUUID();
		const asyncCtx = buildAsyncContext(ctx, deps, ctx.cwd, data.runtime);
		const asyncChain = wrapChainTasksForFork(chainResult.requestedAsync.chain, params.context);
		return executeAsyncChain(id, {
			chain: asyncChain,
			task: params.task,
			agents,
			ctx: asyncCtx,
			availableModels: ctx.modelRegistry.getAvailable().map(toModelInfo),
			cwd: effectiveCwd,
			maxOutput: params.maxOutput,
			artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
			artifactConfig,
			shareEnabled,
			sessionRoot,
			chainSkills: chainResult.requestedAsync.chainSkills,
			originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
			sessionFilesByFlatIndex: collectChainSessionFiles(asyncChain, (index) => sessionFileForIndex(index, effectiveCwd)),
			dynamicFanoutMaxItems: deps.config.chain?.dynamicFanout?.maxItems,
			maxSubagentDepth: currentMaxSubagentDepth,
			worktreeSetupHook: deps.config.worktreeSetupHook,
			worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
			worktreeTeardownHook: deps.config.worktreeTeardownHook,
			worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
			controlConfig,
			nestedRoute: data.nestedRoute,
			forwardedFlags: deps.forwardedFlags,
			projectTrust: deps.projectTrust,
		});
	}

	const chainDetails = chainResult.details ? compactForegroundDetails({ ...chainResult.details, runId }) : undefined;
	if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
	if (chainDetails) rememberForegroundRun(deps.state, { runtime: data.runtime, sessionRoot: data.sessionRoot, runId, mode: "chain", cwd: effectiveCwd, results: chainDetails.results });
	recordSyncCost(deps.state.grandTotal, runId, (chainDetails?.results.reduce((sum, r) => sum + r.usage.cost, 0) ?? 0) + sumNestedCost(foregroundControl?.nestedChildren));
	renderGrandTotal(deps.state);

	return chainDetails ? { ...chainResult, details: chainDetails } : chainResult;
}

interface ForegroundParallelRunInput {
	runtime: PiRuntimeIdentity;
	tasks: TaskParam[];
	taskTexts: string[];
	agents: AgentConfig[];
	ctx: ExtensionContext;
	signal: AbortSignal;
	runId: string;
	sessionDirForIndex: (idx?: number) => string | undefined;
	sessionFileForIndex: (idx: number, cwd: string) => string | undefined;
	shareEnabled: boolean;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	maxOutput?: MaxOutputConfig;
	paramsCwd: string;
	maxSubagentDepths: number[];
	availableModels: ModelInfo[];
	modelOverrides: (string | undefined)[];
	behaviors: Array<ReturnType<typeof resolveStepBehavior>>;
	firstProgressIndex: number;
	controlConfig: ResolvedControlConfig;
	onControlEvent?: (event: ControlEvent) => void;
	foregroundControl?: SubagentState["foregroundControls"] extends Map<string, infer T> ? T : never;
	concurrencyLimit: number;
	resolveConfig: (cwd: string) => ExtensionConfig;
	liveResults: (SingleResult | undefined)[];
	liveProgress: (AgentProgress | undefined)[];
	onUpdate?: (r: AgentToolResult<Details>) => void;
	worktreeSetup?: WorktreeSetup;
	forwardedFlags?: string[];
	projectTrust?: ProjectTrust;
}

function buildParallelModeError(message: string): AgentToolResult<Details> {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
		details: { mode: "parallel" as const, results: [] },
	};
}

function createParallelWorktreeSetup(
	enabled: boolean | undefined,
	cwd: string,
	runId: string,
	tasks: TaskParam[],
	setupHook: ExtensionConfig["worktreeSetupHook"],
	setupHookTimeoutMs: ExtensionConfig["worktreeSetupHookTimeoutMs"],
	teardownHook: ExtensionConfig["worktreeTeardownHook"],
	teardownHookTimeoutMs: ExtensionConfig["worktreeTeardownHookTimeoutMs"],
): { setup?: WorktreeSetup; errorResult?: AgentToolResult<Details> } {
	if (!enabled) return {};
	try {
		return {
			setup: createWorktrees(cwd, runId, tasks.length, {
				agents: tasks.map((task) => task.agent),
				setupHook: setupHook
					? { hookPath: setupHook, timeoutMs: setupHookTimeoutMs }
					: undefined,
				teardownHook: teardownHook
					? { hookPath: teardownHook, timeoutMs: teardownHookTimeoutMs }
					: undefined,
			}),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { errorResult: buildParallelModeError(message) };
	}
}

function buildParallelWorktreeTaskCwdError(
	tasks: ReadonlyArray<{ agent: string; cwd?: string }>,
	sharedCwd: string,
): string | undefined {
	const conflict = findWorktreeTaskCwdConflict(tasks, sharedCwd);
	if (!conflict) return undefined;
	return formatWorktreeTaskCwdConflict(conflict, sharedCwd);
}

function buildChainWorktreeTaskCwdError(chain: ChainStep[], sharedCwd: string): string | undefined {
	for (let stepIndex = 0; stepIndex < chain.length; stepIndex++) {
		const step = chain[stepIndex]!;
		if (!isParallelStep(step) || !step.worktree) continue;
		const stepCwd = resolveChildCwd(sharedCwd, step.cwd);
		const conflict = findWorktreeTaskCwdConflict(step.parallel, stepCwd);
		if (!conflict) continue;
		const detail = formatWorktreeTaskCwdConflict(conflict, stepCwd);
		return `parallel chain step ${stepIndex + 1}: ${detail}`;
	}
	return undefined;
}

function resolveParallelTaskCwd(
	task: TaskParam,
	paramsCwd: string,
	worktreeSetup: WorktreeSetup | undefined,
	index: number,
): string {
	if (worktreeSetup) return worktreeSetup.worktrees[index]!.agentCwd;
	return resolveChildCwd(paramsCwd, task.cwd);
}

function buildParallelWorktreeSuffix(
	worktreeSetup: WorktreeSetup | undefined,
	artifactsDir: string,
	runId: string,
	tasks: TaskParam[],
): string {
	if (!worktreeSetup) return "";
	const diffsDir = path.join(artifactsDir, runId, "worktree-diffs");
	const diffs = diffWorktrees(worktreeSetup, tasks.map((task) => task.agent), diffsDir);
	return formatWorktreeDiffSummary(diffs);
}

function resolveParallelTaskOutput(input: {
	output: string | boolean | undefined;
	task: TaskParam;
	paramsCwd: string;
	ctxCwd: string;
	worktreeSetup: WorktreeSetup | undefined;
	artifactsDir: string;
	runId: string;
	index: number;
}): { path: string | undefined } | { error: string } {
	const taskCwd = resolveParallelTaskCwd(input.task, input.paramsCwd, input.worktreeSetup, input.index);
	return resolveParallelTaskOutputPath({
		output: input.output,
		ctxCwd: input.ctxCwd,
		taskCwd,
		isolated: Boolean(input.worktreeSetup),
		runDir: path.join(input.artifactsDir, input.runId),
		index: input.index,
	});
}

function findDuplicateParallelOutputPath(input: {
	tasks: TaskParam[];
	behaviors: ResolvedStepBehavior[];
	paramsCwd: string;
	ctxCwd: string;
	worktreeSetup?: WorktreeSetup;
	artifactsDir: string;
	runId: string;
}): string | undefined {
	const seen = new Map<string, { index: number; agent: string }>();
	for (let index = 0; index < input.tasks.length; index++) {
		const behavior = input.behaviors[index];
		if (!behavior?.output) continue;
		const task = input.tasks[index]!;
		const resolved = resolveParallelTaskOutput({
			output: behavior.output,
			task,
			paramsCwd: input.paramsCwd,
			ctxCwd: input.ctxCwd,
			worktreeSetup: input.worktreeSetup,
			artifactsDir: input.artifactsDir,
			runId: input.runId,
			index,
		});
		if ("error" in resolved) return resolved.error;
		const outputPath = resolved.path;
		if (!outputPath) continue;
		const previous = seen.get(outputPath);
		if (previous) {
			return `Parallel tasks ${previous.index + 1} (${previous.agent}) and ${index + 1} (${task.agent}) resolve output to the same path: ${outputPath}. Use distinct output paths.`;
		}
		seen.set(outputPath, { index, agent: task.agent });
	}
	return undefined;
}

async function runForegroundParallelTasks(input: ForegroundParallelRunInput): Promise<SingleResult[]> {
	const childIds = input.tasks.map((task, index) => createForegroundChild(input.foregroundControl, task.agent, task.label, index));
	return mapConcurrent(input.tasks, input.concurrencyLimit, async (task, index) => {
		const behavior = input.behaviors[index];
		const effectiveSkills = behavior?.skills;
		const taskCwd = resolveParallelTaskCwd(task, input.paramsCwd, input.worktreeSetup, index);
		const readInstructions = behavior
			? buildChainInstructions({ ...behavior, output: false, progress: false }, taskCwd, false)
			: { prefix: "", suffix: "" };
		const progressInstructions = behavior
			? buildChainInstructions({ ...behavior, output: false, reads: false }, input.paramsCwd, index === input.firstProgressIndex)
			: { prefix: "", suffix: "" };
		const resolvedOutput = resolveParallelTaskOutput({
			output: behavior?.output,
			task,
			paramsCwd: input.paramsCwd,
			ctxCwd: input.ctx.cwd,
			worktreeSetup: input.worktreeSetup,
			artifactsDir: input.artifactsDir,
			runId: input.runId,
			index,
		});
		const outputPath = "error" in resolvedOutput ? undefined : resolvedOutput.path;
		const taskText = injectSingleOutputInstruction(
			`${readInstructions.prefix}${input.taskTexts[index]!}${progressInstructions.suffix}`,
			outputPath,
		);
		const interruptController = new AbortController();
		if (input.foregroundControl) {
			input.foregroundControl.currentAgent = task.agent;
			input.foregroundControl.currentIndex = index;
			input.foregroundControl.currentActivityState = undefined;
			input.foregroundControl.updatedAt = Date.now();
		}
		const agentConfig = input.agents.find((agent) => agent.name === task.agent);
		const id = childIds[index];
		updateForegroundChild(input.foregroundControl, id, { status: "running" });
		const unregister = registerForegroundInterrupt(input.foregroundControl, id, () => {
			if (interruptController.signal.aborted) return false;
			interruptController.abort();
			return true;
		});
		return runSync(input.ctx.cwd, input.agents, task.agent, taskText, {
			onBackend: (backend) => setForegroundBackend(input.foregroundControl, id, backend),
			id,
			label: task.label,
			runtime: input.runtime,
			cwd: taskCwd,
			signal: input.signal,
			interruptSignal: interruptController.signal,
			runId: input.runId,
			executionBackend: input.resolveConfig(taskCwd).executionBackend,
			index,
			sessionDir: input.sessionDirForIndex(index),
			sessionFile: input.sessionFileForIndex(index, taskCwd),
			share: input.shareEnabled,
			artifactsDir: input.artifactConfig.enabled ? input.artifactsDir : undefined,
			artifactConfig: input.artifactConfig,
			maxOutput: input.maxOutput,
			outputPath,
			outputMode: behavior?.outputMode,
			maxSubagentDepth: input.maxSubagentDepths[index],
			controlConfig: input.controlConfig,
			onControlEvent: input.onControlEvent,
			nestedRoute: input.foregroundControl?.nestedRoute,
			modelOverride: input.modelOverrides[index],
			settings: task.settings,
			availableModels: input.availableModels,
			preferredModelProvider: input.ctx.model?.provider,
			uncredentialedProviders: listUncredentialedProviders(input.ctx.modelRegistry),
			parentModel: parentModelFullId(input.ctx.model),
			parentThinking: input.ctx.thinkingLevel,
			parentSessionLabel: resolveSessionLabel(input.ctx.sessionManager),
			parentSessionId: input.ctx.sessionManager.getSessionId(),
			skills: effectiveSkills === false ? [] : effectiveSkills,
			acceptance: task.acceptance,
			acceptanceContext: { mode: "parallel" },
			forwardedFlags: input.forwardedFlags,
			projectTrust: input.projectTrust,
			onUpdate: (progressUpdate) => {
				updateForegroundChild(input.foregroundControl, id, { status: "running" }, progressUpdate.details?.progress?.[0]);
				const stepResults = progressUpdate.details?.results || [];
				const stepProgress = progressUpdate.details?.progress || [];
				if (input.foregroundControl && stepProgress.length > 0) {
					const current = stepProgress[0];
					input.foregroundControl.currentAgent = task.agent;
					input.foregroundControl.currentIndex = index;
					input.foregroundControl.currentActivityState = current?.activityState;
					input.foregroundControl.lastActivityAt = current?.lastActivityAt;
					input.foregroundControl.currentTool = current?.currentTool;
					input.foregroundControl.currentToolStartedAt = current?.currentToolStartedAt;
					input.foregroundControl.currentPath = current?.currentPath;
					input.foregroundControl.turnCount = current?.turnCount;
					input.foregroundControl.tokens = current?.tokens;
					input.foregroundControl.toolCount = current?.toolCount;
					input.foregroundControl.updatedAt = Date.now();
				}
				if (stepResults.length > 0) input.liveResults[index] = stepResults[0];
				if (stepProgress.length > 0) input.liveProgress[index] = stepProgress[0];
				const mergedResults = input.liveResults.filter((result): result is SingleResult => result !== undefined);
				const mergedProgress = input.liveProgress.filter((progress): progress is AgentProgress => progress !== undefined);
				input.onUpdate?.({
					content: progressUpdate.content,
					details: {
						mode: "parallel",
						results: mergedResults,
						progress: mergedProgress,
						controlEvents: progressUpdate.details?.controlEvents,
						totalSteps: input.tasks.length,
					},
				});
			},
		}).then((result) => {
			updateForegroundChild(input.foregroundControl, id, { status: result.interrupted ? "interrupted" : result.exitCode === 0 ? "completed" : "failed", sessionFile: result.sessionFile, error: result.error });
			return result;
		}, (error) => {
			updateForegroundChild(input.foregroundControl, id, { status: "failed" });
			throw error;
		}).finally(() => {
			unregister();
		});
	});
}

async function runParallelPath(data: ExecutionContextData, deps: CallExecutorDeps): Promise<AgentToolResult<Details>> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		sessionDirForIndex,
		sessionFileForIndex,
		shareEnabled,
		artifactConfig,
		artifactsDir,
		backgroundRequestedWhileClarifying,
		onUpdate,
		sessionRoot,
		controlConfig,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];
	const tasks = params.tasks!;
	const maxParallelTasks = resolveTopLevelParallelMaxTasks(deps.config.parallel?.maxTasks);
	const parallelConcurrency = resolveTopLevelParallelConcurrency(params.concurrency, deps.config.parallel?.concurrency);

	if (tasks.length > maxParallelTasks)
		return {
			content: [{ type: "text", text: `Max ${maxParallelTasks} tasks` }],
			isError: true,
			details: { mode: "parallel" as const, results: [] },
		};

	const agentConfigs: AgentConfig[] = [];
	for (const t of tasks) {
		const config = agents.find((a) => a.name === t.agent);
		if (!config) {
			return {
				content: [{ type: "text", text: `Unknown agent: ${t.agent}` }],
				isError: true,
				details: { mode: "parallel" as const, results: [] },
			};
		}
		agentConfigs.push(config);
	}

	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const maxSubagentDepths = agentConfigs.map((config) =>
		resolveChildMaxSubagentDepth(currentMaxSubagentDepth, config.maxSubagentDepth),
	);

	if (params.worktree) {
		const worktreeTaskCwdError = buildParallelWorktreeTaskCwdError(tasks, effectiveCwd);
		if (worktreeTaskCwdError) return buildParallelModeError(worktreeTaskCwdError);
	}

	const currentProvider = ctx.model?.provider;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	let taskTexts = tasks.map((t) => t.task);
	const skillOverrides: (string[] | false | undefined)[] = tasks.map((t) =>
		normalizeSkillInput(t.skill),
	);
	const behaviorOverrides: StepOverrides[] = tasks.map((task, index) => ({
		output: normalizeTopLevelOutput(task.output, agentConfigs[index]?.output),
		...(task.outputMode !== undefined ? { outputMode: task.outputMode } : {}),
		...(task.reads !== undefined && task.reads !== true ? { reads: task.reads } : {}),
		progress: task.progress ?? false,
		...(skillOverrides[index] !== undefined ? { skills: skillOverrides[index] } : {}),
		...(task.model ? { model: task.model } : {}),
	}));
	const modelOverrides: (string | undefined)[] = tasks.map((_, i) =>
		resolveModelCandidate(behaviorOverrides[i]?.model ?? agentConfigs[i]?.model, availableModels, currentProvider),
	);

	if (params.clarify === true && ctx.hasUI) {
		const behaviors = agentConfigs.map((c, i) =>
			resolveStepBehavior(c, behaviorOverrides[i]!),
		);
		const availableSkills = discoverAvailableSkills(effectiveCwd);

		const result = await ctx.ui.custom<ChainClarifyResult>(
			(tui, theme, _kb, done) =>
				new ChainClarifyComponent(
					tui, theme,
					agentConfigs,
					taskTexts,
					"",
					undefined,
					behaviors,
					availableModels,
					currentProvider,
					availableSkills,
					done,
					"parallel",
				),
			{ overlay: true, overlayOptions: { anchor: "center", width: 84, maxHeight: "80%" } },
		);

		if (!result || !result.confirmed) {
			return { content: [{ type: "text", text: "Cancelled" }], details: { mode: "parallel", results: [] } };
		}

		taskTexts = result.templates;
		for (let i = 0; i < result.behaviorOverrides.length; i++) {
			const override = result.behaviorOverrides[i];
			if (override?.model) {
				modelOverrides[i] = override.model;
				behaviorOverrides[i]!.model = override.model;
			}
			if (override?.output !== undefined) behaviorOverrides[i]!.output = override.output;
			if (override?.reads !== undefined) behaviorOverrides[i]!.reads = override.reads;
			if (override?.progress !== undefined) behaviorOverrides[i]!.progress = override.progress;
			if (override?.skills !== undefined) {
				skillOverrides[i] = override.skills;
				behaviorOverrides[i]!.skills = override.skills;
			}
		}

		if (result.runInBackground) {
			if (!isAsyncAvailable(data.runtime)) {
				return {
					content: [{ type: "text", text: `Cannot resolve jiti from selected Pi installation ${data.runtime.piPackageRoot}` }],
					isError: true,
					details: { mode: "parallel" as const, results: [] },
				};
			}
			const id = randomUUID();
			const asyncCtx = buildAsyncContext(ctx, deps, ctx.cwd, data.runtime);
			const parallelTasks = tasks.map((t, i) => {
				const taskText = params.context === "fork" ? wrapForkTask(taskTexts[i]!) : taskTexts[i]!;
				const progress = taskDisallowsFileUpdates(taskText) ? false : behaviorOverrides[i]?.progress;
				return {
					agent: t.agent,
					label: t.label,
					task: taskText,
					cwd: t.cwd,
					...(modelOverrides[i] ? { model: modelOverrides[i] } : {}),
					...(skillOverrides[i] !== undefined ? { skill: skillOverrides[i] } : {}),
					...(behaviorOverrides[i]?.output !== undefined ? { output: behaviorOverrides[i]!.output } : {}),
					...(behaviorOverrides[i]?.outputMode !== undefined ? { outputMode: behaviorOverrides[i]!.outputMode } : {}),
					...(behaviorOverrides[i]?.reads !== undefined ? { reads: behaviorOverrides[i]!.reads } : {}),
					...(progress !== undefined ? { progress } : {}),
					...(t.settings !== undefined ? { settings: t.settings } : {}),
					...(t.acceptance !== undefined ? { acceptance: t.acceptance } : {}),
				};
			});
			return executeAsyncChain(id, {
				chain: [{ parallel: parallelTasks, concurrency: parallelConcurrency, worktree: params.worktree }],
				resultMode: "parallel",
				agents,
				ctx: asyncCtx,
				availableModels,
				cwd: effectiveCwd,
				maxOutput: params.maxOutput,
				artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
				artifactConfig,
				shareEnabled,
				sessionRoot,
				chainSkills: [],
				originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
				sessionFilesByFlatIndex: tasks.map((_, index) => sessionFileForIndex(index, effectiveCwd)),
				maxSubagentDepth: currentMaxSubagentDepth,
				worktreeSetupHook: deps.config.worktreeSetupHook,
				worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
				worktreeTeardownHook: deps.config.worktreeTeardownHook,
				worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
				controlConfig,
				forwardedFlags: deps.forwardedFlags,
				projectTrust: deps.projectTrust,
			});
		}
	}

	const behaviors = agentConfigs.map((config, index) => suppressProgressForReadOnlyTask(resolveStepBehavior(config, behaviorOverrides[index]!), taskTexts[index]));
	const firstProgressIndex = behaviors.findIndex((behavior) => behavior.progress);
	const liveResults: (SingleResult | undefined)[] = new Array(tasks.length).fill(undefined);
	const liveProgress: (AgentProgress | undefined)[] = new Array(tasks.length).fill(undefined);
	const foregroundControl = deps.state.foregroundControls.get(runId);
	const stopped = stoppingAncestor(data.nestedRoute, runId);
	if (foregroundControl?.stopping || stopped) return buildParallelModeError(`Subagent launch refused: ${(stopped ?? runId).slice(0, 6)} is stopping.`);
	const { setup: worktreeSetup, errorResult } = createParallelWorktreeSetup(
		params.worktree,
		effectiveCwd,
		runId,
		tasks,
		deps.config.worktreeSetupHook,
		deps.config.worktreeSetupHookTimeoutMs,
		deps.config.worktreeTeardownHook,
		deps.config.worktreeTeardownHookTimeoutMs,
	);
	if (errorResult) return errorResult;

	try {
		const duplicateOutputError = findDuplicateParallelOutputPath({
			tasks,
			behaviors,
			paramsCwd: effectiveCwd,
			ctxCwd: ctx.cwd,
			worktreeSetup,
			artifactsDir,
			runId,
		});
		if (duplicateOutputError) return buildParallelModeError(duplicateOutputError);
		for (let index = 0; index < tasks.length; index++) {
			const resolved = resolveParallelTaskOutput({
				output: behaviors[index]?.output,
				task: tasks[index]!,
				paramsCwd: effectiveCwd,
				ctxCwd: ctx.cwd,
				worktreeSetup,
				artifactsDir,
				runId,
				index,
			});
			if ("error" in resolved) return buildParallelModeError(resolved.error);
			const validationError = validateFileOnlyOutputMode(behaviors[index]?.outputMode, resolved.path, `Parallel task ${index + 1} (${tasks[index]!.agent})`);
			if (validationError) return buildParallelModeError(validationError);
		}

		const parallelProgressPrecreated = firstProgressIndex !== -1;
		if (parallelProgressPrecreated) writeInitialProgressFile(effectiveCwd);

		if (params.context === "fork") {
			for (let i = 0; i < taskTexts.length; i++) {
				taskTexts[i] = wrapForkTask(taskTexts[i]!);
			}
		}

		const onUpdateWithCost = onUpdate
			? (r: AgentToolResult<Details>) => {
				const liveCost = r.details?.results?.reduce((sum, res) => sum + (res.usage?.cost ?? 0), 0) ?? 0;
				recordSyncCost(deps.state.grandTotal, runId, liveCost);
				renderGrandTotal(deps.state);
				onUpdate(r);
			}
			: undefined;

		const results = await runForegroundParallelTasks({
			runtime: data.runtime,
			tasks,
			taskTexts,
			agents,
			ctx,
			signal,
			runId,
			sessionDirForIndex,
			sessionFileForIndex: data.sessionFileHintForIndex,
			shareEnabled,
			artifactConfig,
			artifactsDir,
			maxOutput: params.maxOutput,
			paramsCwd: effectiveCwd,
			availableModels,
			modelOverrides,
			behaviors,
			firstProgressIndex: parallelProgressPrecreated ? -1 : firstProgressIndex,
			controlConfig,
			onControlEvent,
			foregroundControl,
			concurrencyLimit: parallelConcurrency,
			maxSubagentDepths,
			liveResults,
			liveProgress,
			onUpdate: onUpdateWithCost,
			worktreeSetup,
			forwardedFlags: deps.forwardedFlags,
			projectTrust: deps.projectTrust,
			resolveConfig: deps.resolveConfig,
		});
		if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
		recordSyncCost(deps.state.grandTotal, runId, results.reduce((sum, r) => sum + r.usage.cost, 0) + sumNestedCost(foregroundControl?.nestedChildren));
		renderGrandTotal(deps.state);
		for (let i = 0; i < results.length; i++) {
			const run = results[i]!;
			recordRun(run.agent, taskTexts[i]!, run.exitCode, run.progressSummary?.durationMs ?? 0);
		}

		for (const result of results) {
			if (result.progress) allProgress.push(result.progress);
			if (result.artifactPaths) allArtifactPaths.push(result.artifactPaths);
		}

		const worktreeSuffix = buildParallelWorktreeSuffix(worktreeSetup, artifactsDir, runId, tasks);
		const withWorktreeSuffix = (text: string): string => (worktreeSuffix ? `${text}\n\n${worktreeSuffix}` : text);

		const interrupted = results.find((result) => result.interrupted);
		const details = compactForegroundDetails({
			mode: "parallel",
			runId,
			results,
			progress: params.includeProgress ? allProgress : undefined,
			artifacts: allArtifactPaths.length ? { dir: artifactsDir, files: allArtifactPaths } : undefined,
		});
		rememberForegroundRun(deps.state, { runtime: data.runtime, sessionRoot: data.sessionRoot, runId, mode: "parallel", cwd: effectiveCwd, results: details.results });
		const targetedStopsOnly = interrupted && stoppedChildrenOnly(foregroundControl, results);
		if (interrupted && !targetedStopsOnly) {
			return {
				content: [{ type: "text", text: withWorktreeSuffix(`Parallel run paused after interrupt (${interrupted.agent}). Waiting for explicit next action.`) + formatInterruptedCleanup(results) }],
				details,
			};
		}

		if (foregroundControl) updateForegroundNestedProjection(foregroundControl);

		const ok = results.filter((result) => result.exitCode === 0 && !result.interrupted).length;
		const downgradeNote = backgroundRequestedWhileClarifying ? " (background requested, but clarify kept this run foreground)" : "";
		const aggregatedOutput = aggregateParallelOutputs(
			results.map((result) => ({
				agent: result.agent,
				output: result.truncation?.text || getSingleResultOutput(result),
				exitCode: result.exitCode,
				interrupted: result.interrupted,
				error: result.error,
			})),
			(i, agent) => `=== Task ${i + 1}: ${agent} ===`,
		);

		const summary = `${ok}/${results.length} succeeded${downgradeNote}`;
		const fullContent = withWorktreeSuffix(`${summary}\n\n${aggregatedOutput}`) + formatInterruptedCleanup(results);

		return {
			content: [{ type: "text", text: fullContent }],
			details,
		};
	} finally {
		if (worktreeSetup) cleanupWorktrees(worktreeSetup);
	}
}

async function runSinglePath(data: ExecutionContextData, deps: CallExecutorDeps): Promise<AgentToolResult<Details>> {
	const {
		params,
		effectiveCwd,
		agents,
		ctx,
		signal,
		runId,
		sessionDirForIndex,
		sessionFileForIndex,
		shareEnabled,
		artifactConfig,
		artifactsDir,
		onUpdate,
		sessionRoot,
		controlConfig,
	} = data;
	const onControlEvent = createForegroundControlNotifier(data, deps);
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];
	const agentConfig = agents.find((a) => a.name === params.agent);
	if (!agentConfig) {
		return {
			content: [{ type: "text", text: `Unknown agent: ${params.agent}` }],
			isError: true,
			details: { mode: "single", results: [] },
		};
	}

	const currentProvider = ctx.model?.provider;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	let task = params.task ?? "";
	let modelOverride: string | undefined = resolveModelCandidate(
		(params.model as string | undefined) ?? agentConfig.model,
		availableModels,
		currentProvider,
	);
	let skillOverride: string[] | false | undefined = normalizeSkillInput(params.skill);
	let effectiveOutput = normalizeTopLevelOutput(params.output, agentConfig.output);
	const effectiveOutputMode = params.outputMode ?? "inline";
	const currentMaxSubagentDepth = resolveCurrentMaxSubagentDepth(deps.config.maxSubagentDepth);
	const maxSubagentDepth = resolveChildMaxSubagentDepth(currentMaxSubagentDepth, agentConfig.maxSubagentDepth);

	if (params.clarify === true && ctx.hasUI) {
		const behavior = resolveStepBehavior(agentConfig, { output: effectiveOutput, skills: skillOverride });
		const availableSkills = discoverAvailableSkills(effectiveCwd);

		const result = await ctx.ui.custom<ChainClarifyResult>(
			(tui, theme, _kb, done) =>
				new ChainClarifyComponent(
					tui, theme,
					[agentConfig],
					[task],
					task,
					undefined,
					[behavior],
					availableModels,
					currentProvider,
					availableSkills,
					done,
					"single",
				),
			{ overlay: true, overlayOptions: { anchor: "center", width: 84, maxHeight: "80%" } },
		);

		if (!result || !result.confirmed) {
			return { content: [{ type: "text", text: "Cancelled" }], details: { mode: "single", results: [] } };
		}

		task = result.templates[0]!;
		const override = result.behaviorOverrides[0];
		if (override?.model) modelOverride = override.model;
		if (override?.output !== undefined) effectiveOutput = normalizeTopLevelOutput(override.output, agentConfig.output);
		if (override?.skills !== undefined) skillOverride = override.skills;

		if (result.runInBackground) {
			if (!isAsyncAvailable(data.runtime)) {
				return {
					content: [{ type: "text", text: `Cannot resolve jiti from selected Pi installation ${data.runtime.piPackageRoot}` }],
					isError: true,
					details: { mode: "single" as const, results: [] },
				};
			}
			const id = randomUUID();
			const asyncCtx = buildAsyncContext(ctx, deps, ctx.cwd, data.runtime);
			return executeAsyncSingle(id, {
				label: params.label,
				agent: params.agent!,
				task: params.context === "fork" ? wrapForkTask(task) : task,
				agentConfig,
				ctx: asyncCtx,
				availableModels,
				cwd: effectiveCwd,
				maxOutput: params.maxOutput,
				artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
				artifactConfig,
				shareEnabled,
				sessionRoot,
				originSessionRoot: params.context === "fork" ? sessionRoot : undefined,
				sessionFile: sessionFileForIndex(0, effectiveCwd),
				skills: skillOverride === false ? [] : skillOverride,
				output: effectiveOutput,
				outputMode: effectiveOutputMode,
				modelOverride,
				settings: params.settings,
				maxSubagentDepth,
				worktreeSetupHook: deps.config.worktreeSetupHook,
				worktreeSetupHookTimeoutMs: deps.config.worktreeSetupHookTimeoutMs,
				worktreeTeardownHook: deps.config.worktreeTeardownHook,
				worktreeTeardownHookTimeoutMs: deps.config.worktreeTeardownHookTimeoutMs,
				controlConfig,
				forwardedFlags: deps.forwardedFlags,
				projectTrust: deps.projectTrust,
			});
		}
	}

	if (params.context === "fork") {
		task = wrapForkTask(task);
	}
	const cleanTask = task;
	const outputPath = resolveSingleOutputPath(effectiveOutput, ctx.cwd, effectiveCwd);
	const validationError = validateFileOnlyOutputMode(effectiveOutputMode, outputPath, `Single run (${params.agent})`);
	if (validationError) {
		return { content: [{ type: "text", text: validationError }], isError: true, details: { mode: "single", results: [] } };
	}
	task = injectSingleOutputInstruction(task, outputPath);

	let effectiveSkills: string[] | undefined;
	if (skillOverride === false) {
		effectiveSkills = [];
	} else {
		effectiveSkills = skillOverride;
	}
	const interruptController = new AbortController();
	const foregroundControl = deps.state.foregroundControls.get(runId);
	const id = createForegroundChild(foregroundControl, params.agent!, params.label, 0);
	updateForegroundChild(foregroundControl, id, { status: "running" });
	if (foregroundControl) {
		foregroundControl.currentAgent = params.agent;
		foregroundControl.currentIndex = 0;
		foregroundControl.currentActivityState = undefined;
		foregroundControl.updatedAt = Date.now();
	}
	const unregister = registerForegroundInterrupt(foregroundControl, id, () => {
		if (interruptController.signal.aborted) return false;
		interruptController.abort();
		return true;
	});

	const forwardSingleUpdate = (update: AgentToolResult<Details>) => {
		updateForegroundChild(foregroundControl, id, { status: "running" }, update.details?.progress?.[0]);
		if (foregroundControl) {
			const firstProgress = update.details?.progress?.[0];
			foregroundControl.currentAgent = params.agent;
			foregroundControl.currentIndex = firstProgress?.index ?? 0;
			foregroundControl.currentActivityState = firstProgress?.activityState;
			foregroundControl.lastActivityAt = firstProgress?.lastActivityAt;
			foregroundControl.currentTool = firstProgress?.currentTool;
			foregroundControl.currentToolStartedAt = firstProgress?.currentToolStartedAt;
			foregroundControl.currentPath = firstProgress?.currentPath;
			foregroundControl.turnCount = firstProgress?.turnCount;
			foregroundControl.tokens = firstProgress?.tokens;
			foregroundControl.toolCount = firstProgress?.toolCount;
			foregroundControl.updatedAt = Date.now();
		}
		recordSyncCost(deps.state.grandTotal, runId, update.details?.results?.[0]?.usage?.cost ?? 0);
		renderGrandTotal(deps.state);
		onUpdate?.(update);
	};

	const r = await runSync(ctx.cwd, agents, params.agent!, task, {
		onBackend: (backend) => setForegroundBackend(foregroundControl, id, backend),
		id,
		label: params.label,
		runtime: data.runtime,
		cwd: effectiveCwd,
		signal,
		interruptSignal: interruptController.signal,
		runId,
		sessionDir: sessionDirForIndex(0),
		sessionFile: data.sessionFileHintForIndex(0, effectiveCwd),
		share: shareEnabled,
		artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
		artifactConfig,
		maxOutput: params.maxOutput,
		outputPath,
		outputMode: effectiveOutputMode,
		maxSubagentDepth,
		onUpdate: forwardSingleUpdate,
		controlConfig,
		onControlEvent,
		nestedRoute: foregroundControl?.nestedRoute,
		index: 0,
		modelOverride,
		settings: params.settings,
		availableModels,
		preferredModelProvider: currentProvider,
		uncredentialedProviders: listUncredentialedProviders(ctx.modelRegistry),
		parentModel: parentModelFullId(ctx.model),
		parentThinking: ctx.thinkingLevel,
		parentSessionLabel: resolveSessionLabel(ctx.sessionManager),
		parentSessionId: ctx.sessionManager.getSessionId(),
		skills: effectiveSkills,
		acceptance: params.acceptance,
		acceptanceContext: { mode: "single" },
		forwardedFlags: deps.forwardedFlags,
		projectTrust: deps.projectTrust,
		executionBackend: deps.config.executionBackend,
	}).then((result) => {
		updateForegroundChild(foregroundControl, id, { status: result.interrupted ? "interrupted" : result.exitCode === 0 ? "completed" : "failed", sessionFile: result.sessionFile, error: result.error });
		return result;
	}, (error) => {
		updateForegroundChild(foregroundControl, id, { status: "failed" });
		throw error;
	}).finally(() => {
		unregister();
	});
	if (foregroundControl?.currentIndex === 0) {
		foregroundControl.currentActivityState = r.progress?.activityState;
		foregroundControl.lastActivityAt = r.progress?.lastActivityAt;
		foregroundControl.currentTool = r.progress?.currentTool;
		foregroundControl.currentToolStartedAt = r.progress?.currentToolStartedAt;
		foregroundControl.currentPath = r.progress?.currentPath;
		foregroundControl.turnCount = r.progress?.turnCount;
		foregroundControl.tokens = r.progress?.tokens;
		foregroundControl.toolCount = r.progress?.toolCount;
		foregroundControl.updatedAt = Date.now();
	}
	if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
	recordSyncCost(deps.state.grandTotal, runId, r.usage.cost + sumNestedCost(foregroundControl?.nestedChildren));
	renderGrandTotal(deps.state);
	recordRun(params.agent!, cleanTask, r.exitCode, r.progressSummary?.durationMs ?? 0);

	if (r.progress) allProgress.push(r.progress);
	if (r.artifactPaths) allArtifactPaths.push(r.artifactPaths);

	const fullOutput = getSingleResultOutput(r);
	const displayOutput = r.outputMode === "file-only" ? r.finalOutput : finalizeSingleOutput({
		fullOutput,
		truncatedOutput: r.truncation?.text,
		outputPath,
		outputMode: r.outputMode,
		exitCode: r.exitCode,
		savedPath: r.savedOutputPath,
		outputReference: r.outputReference,
		saveError: r.outputSaveError,
	}).displayOutput;
	const details = compactForegroundDetails({
		mode: "single",
		runId,
		results: [r],
		progress: params.includeProgress ? allProgress : undefined,
		artifacts: allArtifactPaths.length ? { dir: artifactsDir, files: allArtifactPaths } : undefined,
		truncation: r.truncation,
	});
	rememberForegroundRun(deps.state, { runtime: data.runtime, sessionRoot: data.sessionRoot, runId, mode: "single", cwd: effectiveCwd, results: details.results });

	if (!r.interrupted) {
		if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
	}


	if (r.interrupted) {
		return {
			content: [{ type: "text", text: `Run paused after interrupt (${params.agent}). Waiting for explicit next action.` + formatInterruptedCleanup([r]) }],
			details,
		};
	}

	if (r.exitCode !== 0) {
		const text = r.outputMode === "file-only" && !blockedLine(r.error ?? "")
			? `FAILED (exit code ${r.exitCode})${r.error ? `: ${r.error}` : ""}\n\n${r.finalOutput ?? ""}`
			: r.error || "Failed";
		return { content: [{ type: "text", text }], details, isError: true };
	}
	return {
		content: [{ type: "text", text: displayOutput || "(no output)" }],
		details,
	};
}

export function createSubagentExecutor(services: ExecutorDeps): {
	execute: (
		id: string,
		params: SubagentParamsLike,
		signal: AbortSignal,
		onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	) => Promise<AgentToolResult<Details>>;
} {
	let runtime: PiRuntimeIdentity | undefined;
	let runtimeError: unknown;
	try {
		// SDK hosts are not launched through Pi's CLI; the installation this extension was loaded from is the fallback.
		runtime = (services.captureRuntime ?? (() => capturePiRuntime({ installRoot: getPackageDir() })))();
	} catch (error) {
		runtimeError = error;
	}
	const execute = async (
		_id: string,
		params: SubagentParamsLike,
		signal: AbortSignal,
		onUpdate: ((r: AgentToolResult<Details>) => void) | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<Details>> => {
		const requestCwd = resolveRequestedCwd(ctx.cwd, params.cwd);
		const config = services.resolveConfig(requestCwd);
		const deps: CallExecutorDeps = { ...services, config, forwardedFlags: deriveForwardedFlags(process.argv, config), projectTrust: resolveProjectTrust(ctx.cwd, ctx.isProjectTrusted(), hasTrustRequiringProjectResources), asyncByDefault: config.asyncByDefault === true };
		deps.state.baseCwd = ctx.cwd;
		deps.state.foregroundRuns ??= new Map();
		deps.state.foregroundControls ??= new Map();
		deps.state.lastForegroundControlId ??= null;
		const paramsWithResolvedCwd = params.cwd === undefined ? params : { ...params, cwd: requestCwd };
		if (params.action) {
			if (params.action === "doctor") {
				let currentSessionFile: string | null = null;
				let currentSessionId = deps.state.currentSessionId;
				let sessionError: string | undefined;
				try {
					currentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
					currentSessionId = ctx.sessionManager.getSessionId();
				} catch (error) {
					sessionError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
				}
				return {
					content: [{
						type: "text",
						text: buildDoctorReport({
							cwd: requestCwd,
							config: deps.config,
							state: deps.state,
							requestedSessionDir: paramsWithResolvedCwd.sessionDir,
							runtime,
							runtimeError: runtimeError instanceof Error ? runtimeError.message : runtimeError === undefined ? undefined : String(runtimeError),
							currentSessionFile,
							currentSessionId,
							sessionError,
							expandTilde: deps.expandTilde,
						}),
					}],
					details: { mode: "management", results: [] },
				};
			}
			if (params.action === "status") {
				const targetRunId = paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId;
				if (targetRunId) {
					try {
						const nestedScope = nestedResolutionScopeForExecutor(deps);
						const resolved = resolveSubagentRunId(targetRunId, { state: deps.state, nested: nestedScope, readOnlyLegacy: true });
						if (resolved?.kind === "foreground") {
							const foreground = getForegroundControl(deps.state, resolved.id);
							if (foreground) return foregroundStatusResult(foreground);
						}
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return { content: [{ type: "text", text: message }], isError: true, details: { mode: "management", results: [] } };
					}
				} else {
					const foreground = getForegroundControl(deps.state, undefined);
					if (foreground) return foregroundStatusResult(foreground);
				}
				return inspectSubagentStatus(paramsWithResolvedCwd, { state: deps.state, nested: nestedResolutionScopeForExecutor(deps) });
			}
			if (params.action === "resume") {
				try {
					return await resumeAsyncRun({ params: paramsWithResolvedCwd, requestCwd, ctx, deps });
				} catch (error) {
					return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true, details: { mode: "management", results: [] } };
				}
			}
			if (params.action === "interrupt") {
				try {
					if (params.index !== undefined) throw new Error("interrupt no longer takes an index; pass the id at the start of the child's row.");
					const requested = paramsWithResolvedCwd.id ?? paramsWithResolvedCwd.runId;
					let target: ResolvedStopTarget | undefined;
					if (requested !== undefined) target = resolveSubagentRunId(requested, { target: "interrupt", state: deps.state, nested: nestedResolutionScopeForExecutor(deps) });
					else {
						const foreground = getForegroundControl(deps.state, undefined);
						if (foreground) target = { kind: "run", id: foreground.runId, runId: foreground.runId, name: foreground.mode, state: "running", owner: { kind: "foreground", id: foreground.runId } };
						else {
							const job = getAsyncInterruptTarget(deps.state, undefined);
							if (job) return interruptAsyncRun(deps.state, job.asyncDir, job.asyncId, job.asyncId);
						}
					}
					if (!target) throw new Error("No interrupt-capable run found in this session.");
					if (target.kind === "child" && target.state === "pending") throw new Error(`Subagent ${target.id.slice(0, 6)} (${target.name}) has not started; stop its run to keep it from starting.`);
					if (target.kind === "child" && target.state !== "running") throw new Error(`Subagent ${target.id.slice(0, 6)} (${target.name}) is no longer running: ${target.state}.`);
					if (target.owner.kind === "foreground") {
						const foreground = deps.state.foregroundControls.get(target.runId)!;
						if (!foreground.interrupt?.(target.id)) throw new Error(`Foreground run ${target.runId} has no active child step to interrupt.`);
						return { content: [{ type: "text", text: target.kind === "run" ? `Interrupt requested for foreground run ${target.id}.` : `Interrupt requested for child ${target.id} of foreground run ${target.runId}.` }], details: { mode: "management", results: [] } };
					}
					if (target.owner.kind === "async") {
						if (!target.owner.location.asyncDir) throw new Error("No running async run with an interrupt-capable pid was found.");
						return interruptAsyncRun(deps.state, target.owner.location.asyncDir, target.runId, target.id);
					}
					if (target.kind === "run" && !["running", "queued"].includes(target.state)) throw new Error(`Subagent run ${target.id.slice(0, 6)} is no longer running: ${target.state}.`);
					return await interruptNestedRun(target.owner, target.id);
				} catch (error) {
					return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true, details: { mode: "management", results: [] } };
				}
			}
			if (!(SUBAGENT_ACTIONS as readonly string[]).includes(params.action)) {
				return {
					content: [{ type: "text", text: `Unknown action: ${params.action}. Valid: ${SUBAGENT_ACTIONS.join(", ")}` }],
					isError: true,
					details: { mode: "management" as const, results: [] },
				};
			}
			if (deps.allowMutatingManagementActions === false && MUTATING_MANAGEMENT_ACTIONS.has(params.action)) {
				return {
					content: [{ type: "text", text: `Action '${params.action}' is not available from child-safe subagent fanout mode.` }],
					isError: true,
					details: { mode: "management" as const, results: [] },
				};
			}
			return handleManagementAction(params.action, paramsWithResolvedCwd, { ...ctx, cwd: requestCwd });
		}

		if (!runtime) return toExecutionErrorResult(paramsWithResolvedCwd, runtimeError ?? new Error("Parent runtime capture failed."));

		const { blocked, depth, maxDepth } = checkSubagentDepth(deps.config.maxSubagentDepth);
		if (blocked) {
			return {
				content: [
					{
						type: "text",
						text:
							`Nested subagent call blocked (depth=${depth}, max=${maxDepth}). ` +
							"You are running at the maximum subagent nesting depth. " +
							"Complete your current task directly without delegating to further subagents.",
					},
				],
				isError: true,
				details: { mode: "single" as const, results: [] },
			};
		}

		const normalized = normalizeRepeatedParallelCounts(paramsWithResolvedCwd);
		if (normalized.error) return normalized.error;
		const normalizedParams = applyModelInheritance(normalized.params!);

		let effectiveParams = applyForceTopLevelAsyncOverride(
			normalizedParams,
			depth,
			deps.config.forceTopLevelAsync === true,
		);

		const scope: AgentScope = resolveExecutionAgentScope(effectiveParams.agentScope);
		const effectiveCwd = effectiveParams.cwd ?? ctx.cwd;
		const parentSessionFile = ctx.sessionManager.getSessionFile() ?? null;
		const runId = randomUUID();
		const inheritedNestedRoute = resolveInheritedNestedRouteFromEnv();
		const nestedParentAddress = inheritedNestedRoute ? resolveNestedParentAddressFromEnv() : undefined;
		const nestedRoute = inheritedNestedRoute ?? createNestedRoute(runId);
		const stopped = stoppingAncestor(nestedRoute, runId, undefined, nestedParentAddress?.path);
		if (stopped) return { content: [{ type: "text", text: `Subagent launch refused: ${stopped.slice(0, 6)} is stopping.` }], isError: true, details: { mode: "management", results: [] } };
		deps.state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		const discoveredAgents = deps.discoverAgents(effectiveCwd, scope).agents;
		effectiveParams = applyAgentDefaultContext(effectiveParams, discoveredAgents);
		const hasChain = (effectiveParams.chain?.length ?? 0) > 0;
		const hasTasks = (effectiveParams.tasks?.length ?? 0) > 0;
		const hasSingle = !hasChain && !hasTasks && Boolean(effectiveParams.agent);
		const allowClarifyTaskPrompt = hasChain && effectiveParams.clarify === true && ctx.hasUI && !(effectiveParams.chain?.some(isParallelStep) ?? false);
		const validationError = validateExecutionInput(
			effectiveParams,
			discoveredAgents,
			hasChain,
			hasTasks,
			hasSingle,
			allowClarifyTaskPrompt,
		);
		if (validationError) return validationError;

		const requestedAsync = effectiveParams.async ?? deps.asyncByDefault;
		const backgroundRequestedWhileClarifying = (hasChain || hasTasks) && requestedAsync && effectiveParams.clarify === true;
		const effectiveAsync = requestedAsync && effectiveParams.clarify !== true;
		const controlConfig = resolveControlConfig(deps.config.control, effectiveParams.control);
		const shareEnabled = effectiveParams.share === true;

		const artifactConfig: ArtifactConfig = {
			...DEFAULT_ARTIFACT_CONFIG,
			enabled: effectiveParams.artifacts !== false,
		};
		const artifactsDir = effectiveAsync ? deps.tempArtifactsDir : getArtifactsDir(parentSessionFile);

		const baseSessionRoot = effectiveParams.sessionDir
			? path.resolve(deps.expandTilde(effectiveParams.sessionDir))
			: deps.config.defaultSessionDir
				? path.resolve(deps.expandTilde(deps.config.defaultSessionDir))
				: deps.getSubagentSessionRoot(parentSessionFile);
		let sessionRoot = path.join(baseSessionRoot, runId);
		try {
			fs.mkdirSync(baseSessionRoot, { recursive: true });
			fs.mkdirSync(sessionRoot, { mode: 0o700 });
			sessionRoot = fs.realpathSync.native(sessionRoot);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return toExecutionErrorResult(
				effectiveParams,
				new Error(`Failed to create session directory '${sessionRoot}': ${message}`),
			);
		}
		const sessionDirForIndex = (idx?: number) =>
			path.join(sessionRoot, `run-${idx ?? 0}`);
		let sessionFileForIndex: (idx: number, cwd: string) => string | undefined;
		try {
			sessionFileForIndex = createForkContextResolver(ctx.sessionManager, effectiveParams.context, { sessionDirForIndex }).sessionFileForIndex;
		} catch (error) {
			return toExecutionErrorResult(effectiveParams, error);
		}
		const childSessionFileForIndex = (idx: number, cwd: string) =>
			sessionFileForIndex(idx, cwd) ?? path.join(sessionDirForIndex(idx), "session.jsonl");

		let latestUpdate: AgentToolResult<Details> | undefined;
		const projectUpdate = (update: AgentToolResult<Details>, settled = false): AgentToolResult<Details> => {
			if (!update.details || !foregroundControl) return update;
			const details = { ...update.details, runId };
			const childrenFor = (id: string) => (foregroundControl.nestedChildren ?? []).filter((child) => child.path?.at(-1)?.childId === id);
			const progress = new Map((details.progress ?? []).map((entry) => [entry.id, { ...entry, children: childrenFor(entry.id) }]));
			for (const [id, child] of foregroundControl.children) {
				if (child.state === "pending" && !progress.has(id)) {
					progress.set(id, { id, label: child.label, index: child.index, agent: child.agent, status: "pending", task: "", toolCount: 0, tokens: 0, durationMs: 0, children: childrenFor(id) });
				}
			}
			if (!settled) details.progress = [...progress.values()];
			details.results = details.results.map((result, index) => {
				if (settled && childrenFor(result.id).length === 0) return result;
				const current = result.progress ?? progress.get(result.id) ?? latestUpdate?.details?.results.find((entry) => entry.id === result.id)?.progress;
				const projected = {
					id: result.id, index, agent: result.agent, task: result.task, toolCount: 0, tokens: 0, durationMs: 0,
					...current,
					status: settled ? (result.exitCode === 0 && !result.interrupted ? "completed" as const : "failed" as const) : current?.status ?? "running" as const,
					children: childrenFor(result.id),
				};
				return { ...result, progress: projected };
			});
			return { ...update, details };
		};
		const onUpdateWithContext = onUpdate
			? (update: AgentToolResult<Details>) => {
				latestUpdate = update;
				if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
				onUpdate(withForkContext(projectUpdate(update), effectiveParams.context));
			}
			: undefined;

		const execData: ExecutionContextData = {
			runtime,
			params: effectiveParams,
			effectiveCwd,
			ctx,
			signal,
			onUpdate: onUpdateWithContext,
			agents: discoveredAgents,
			runId,
			shareEnabled,
			sessionRoot,
			sessionDirForIndex,
			sessionFileForIndex,
			sessionFileHintForIndex: childSessionFileForIndex,
			artifactConfig,
			artifactsDir,
			backgroundRequestedWhileClarifying,
			effectiveAsync,
			controlConfig,
			nestedRoute,
		};

		const foregroundMode: "single" | "parallel" | "chain" = hasChain ? "chain" : hasTasks ? "parallel" : "single";
		const foregroundControl: SubagentState["foregroundControls"] extends Map<string, infer T> ? T | undefined : never = effectiveAsync
			? undefined
			: {
				runId,
				mode: foregroundMode,
				startedAt: Date.now(),
				updatedAt: Date.now(),
				currentAgent: undefined,
				currentIndex: undefined,
				currentActivityState: undefined,
				nestedRoute,
				children: new Map(),
			};
		if (foregroundControl) {
			foregroundControl.interrupt = (targetId?: string) => stopForegroundTarget(foregroundControl, targetId);
			deps.state.foregroundControls.set(runId, foregroundControl);
			deps.state.lastForegroundControlId = runId;
		}

		const writeNestedForegroundEvent = (type: "subagent.nested.started" | "subagent.nested.completed", result?: AgentToolResult<Details>): void => {
			if (!inheritedNestedRoute || !nestedParentAddress) return;
			const now = Date.now();
			const details = result?.details;
			const state = type === "subagent.nested.started"
				? "running"
				: result?.isError || details?.results.some((child) => child.exitCode !== 0)
					? "failed"
					: details?.results.some((child) => child.interrupted)
						? "paused"
						: "complete";
			const errorText = result?.isError
				? result.content.find((item) => item.type === "text")?.text
				: undefined;
			const agentsForSummary = hasTasks && effectiveParams.tasks
				? effectiveParams.tasks.map((task) => task.agent)
				: hasChain && effectiveParams.chain
					? effectiveParams.chain.flatMap((step) => isParallelStep(step) ? step.parallel.map((task) => task.agent) : [(step as SequentialStep).agent])
					: effectiveParams.agent ? [effectiveParams.agent] : [];
			try {
				const written = writeNestedEvent(inheritedNestedRoute, {
					type,
					ts: now,
					parentRunId: nestedParentAddress.parentRunId,
					parentStepIndex: nestedParentAddress.parentStepIndex,
					child: {
						runtime,
						sessionRoot,
						capabilityToken: inheritedNestedRoute.capabilityToken,
						id: runId,
						parentRunId: nestedParentAddress.parentRunId,
						parentStepIndex: nestedParentAddress.parentStepIndex,
						depth: nestedParentAddress.depth,
						path: nestedParentAddress.path,
						ownerState: state === "running" ? "live" : "gone",
						mode: foregroundMode,
						state,
						agent: agentsForSummary[0],
						agents: agentsForSummary,
						startedAt: foregroundControl?.startedAt ?? now,
						...(state !== "running" ? { endedAt: now } : {}),
						lastUpdate: now,
						...(errorText ? { error: errorText } : {}),
						...(details?.results.length ? { steps: details.results.map((child, index) => ({
							id: child.id,
							label: child.label,
							index,
							agent: child.agent,
							status: child.interrupted ? "interrupted" : child.exitCode === 0 ? "completed" : "failed",
							...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
							...(child.error ? { error: child.error } : {}),
						})) } : {}),
					},
				});
				if (type === "subagent.nested.started" && written === false) throw new Error("Nested origin stamp was refused.");
			} catch (error) {
				if (type === "subagent.nested.started") throw error;
				console.error("Failed to emit nested foreground status event:", error);
			}
		};

		let abortStopError: string | undefined;
		const stopOnAbort = () => {
			try { foregroundControl?.interrupt?.(); }
			catch (error) { abortStopError = error instanceof Error ? error.message : String(error); }
		};
		if (signal?.aborted) stopOnAbort();
		else signal?.addEventListener("abort", stopOnAbort, { once: true });
		let nestedForegroundStarted = false;
		const nestedProjectionTimer = foregroundControl ? setInterval(() => {
			const previous = JSON.stringify(foregroundControl.nestedChildren);
			try {
				updateForegroundNestedProjection(foregroundControl);
			} catch (error) {
				console.error("Failed to refresh nested foreground status:", error);
				return;
			}
			updateNestedStopInventory(foregroundControl.nestedRoute!, foregroundControl.nestedChildren ?? []);
			if (latestUpdate && onUpdate && JSON.stringify(foregroundControl.nestedChildren) !== previous) {
				onUpdate(withForkContext(projectUpdate(latestUpdate), effectiveParams.context));
			}
		}, POLL_INTERVAL_MS) : undefined;
		nestedProjectionTimer?.unref();
		try {
			const asyncResult = runAsyncPath(execData, deps);
			if (asyncResult) return withForkContext(asyncResult, effectiveParams.context);
			if (foregroundControl) {
				writeNestedForegroundEvent("subagent.nested.started");
				nestedForegroundStarted = true;
			}
			const finish = (result: AgentToolResult<Details>) => {
				if (abortStopError) {
					result.isError = true;
					result.content.unshift({ type: "text", text: abortStopError });
				}
				writeNestedForegroundEvent("subagent.nested.completed", result);
				if (foregroundControl) updateForegroundNestedProjection(foregroundControl);
				return withForkContext(projectUpdate(result, true), effectiveParams.context);
			};
			if (hasChain && effectiveParams.chain) {
				const result = await runChainPath(execData, deps);
				return finish(result);
			}
			if (hasTasks && effectiveParams.tasks) {
				const result = await runParallelPath(execData, deps);
				return finish(result);
			}
			if (hasSingle) {
				const result = await runSinglePath(execData, deps);
				return finish(result);
			}
		} catch (error) {
			const errorResult = toExecutionErrorResult(effectiveParams, error);
			if (nestedForegroundStarted) writeNestedForegroundEvent("subagent.nested.completed", errorResult);
			return errorResult;
		} finally {
			if (nestedProjectionTimer) clearInterval(nestedProjectionTimer);
			signal?.removeEventListener("abort", stopOnAbort);
			if (foregroundControl) {
				clearPendingForegroundControlNotices(deps.state, runId);
				const route = foregroundControl.nestedRoute;
				if (route?.rootRunId === runId) {
					updateForegroundNestedProjection(foregroundControl);
					if (hasLiveNestedDescendants(foregroundControl.nestedChildren)) {
						(deps.state.retainedNestedRoutes ??= new Map()).set(runId, route);
						updateNestedStopInventory(route, foregroundControl.nestedChildren!);
					}
				}
				deps.state.foregroundControls.delete(runId);
				if (deps.state.lastForegroundControlId === runId) {
					deps.state.lastForegroundControlId = null;
				}
			}
		}

		return withForkContext({
			content: [{ type: "text", text: "Invalid params" }],
			isError: true,
			details: { mode: "single" as const, results: [] },
		}, effectiveParams.context);
	};

	return { execute };
}
