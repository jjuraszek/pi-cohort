/**
 * Chain execution logic for subagent tool
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createForegroundChild, updateForegroundChild, setForegroundBackend } from "../shared/nested-events.ts";
import { registerForegroundInterrupt, stoppedChildrenOnly, stoppingAncestor } from "../shared/stop-control.ts";
import type { ProjectTrust } from "../shared/project-trust.ts";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../../agents/agents.ts";
import { ChainClarifyComponent, type ChainClarifyResult, type BehaviorOverride } from "./chain-clarify.ts";
import { parentModelFullId, toModelInfo, type ModelInfo } from "../../shared/model-info.ts";
import { resolveSessionLabel } from "../../shared/session-identity.ts";
import {
	resolveChainTemplates,
	createChainDir,
	removeChainDir,
	resolveStepBehavior,
	resolveParallelBehaviors,
	buildChainInstructions,
	writeInitialProgressFile,
	createParallelDirs,
	suppressProgressForReadOnlyTask,
	aggregateParallelOutputs,
	isDynamicParallelStep,
	isParallelStep,
	type StepOverrides,
	type ChainStep,
	type ParallelStep,
	type SequentialStep,
	type ParallelTaskResult,
	type ResolvedStepBehavior,
	type ResolvedTemplates,
} from "../../shared/settings.ts";
import { discoverAvailableSkills, normalizeSkillInput } from "../../agents/skills.ts";
import type { ExtensionConfig } from "../../shared/types.ts";
import { runSync } from "./execution.ts";
import type { PiRuntimeIdentity } from "../shared/pi-spawn.ts";
import { buildChainSummary, buildChainOutputsSection, buildChainStopSection, formatInterruptedCleanup, type ChainSummaryOptions } from "../../shared/formatters.ts";
import { compactForegroundDetails, getSingleResultOutput, mapConcurrent, resolveChildCwd } from "../../shared/utils.ts";
import { recordRun } from "../shared/run-history.ts";
import {
	cleanupWorktrees,
	removeTrees,
	createWorktrees,
	diffWorktrees,
	findWorktreeTaskCwdConflict,
	formatWorktreeDiffSummary,
	formatWorktreeTaskCwdConflict,
	type WorktreeSetup,
	type WorktreeDiff,
	patchPathForDiff,
} from "../shared/worktree.ts";
import {
	type AgentProgress,
	type ArtifactConfig,
	type ArtifactPaths,
	type ControlEvent,
	type Details,
	type NestedRouteInfo,
	type ResolvedControlConfig,
	type SingleResult,
	MAX_CONCURRENCY,
	resolveChildMaxSubagentDepth,
} from "../../shared/types.ts";
import { listUncredentialedProviders, resolveModelCandidate } from "../shared/model-fallback.ts";
import { applyThinkingSuffix } from "../shared/pi-args.ts";
import { validateFileOnlyOutputMode } from "../shared/single-output.ts";
import { buildWorkflowGraphSnapshot } from "../shared/workflow-graph.ts";
import { ChainOutputValidationError, TreeRegistry, outputEntryFromResult, resolveOutputReferences, validateChainOutputBindings } from "../shared/chain-outputs.ts";
import { createStructuredOutputRuntime } from "../shared/structured-output.ts";
import { collectDynamicResults, DynamicFanoutError, materializeDynamicParallelStep, validateDynamicCollection, type DynamicCollectedResult } from "../shared/dynamic-fanout.ts";
import { acceptanceFailureMessage, aggregateAcceptanceReport, evaluateAcceptance, resolveEffectiveAcceptance } from "../shared/acceptance.ts";
import { buildStopRecord, evaluateStopCondition } from "../shared/stop-conditions.ts";
import type { ChainOutputMap, ChainTaskOutputEntry, StopRecord } from "../../shared/types.ts";

interface ChainExecutionDetailsInput {
	results: SingleResult[];
	includeProgress?: boolean;
	allProgress: AgentProgress[];
	allArtifactPaths: ArtifactPaths[];
	artifactsDir: string;
	chainAgents: string[];
	chainSteps: ChainStep[];
	totalSteps: number;
	currentStepIndex?: number;
	runId: string;
	outputs?: ChainOutputMap;
	stop?: StopRecord;
	currentFlatIndex?: number;
	dynamicChildren?: Record<number, Array<{ agent: string; label?: string; flatIndex: number; itemKey: string; outputName?: string; structured?: boolean; error?: string }>>;
	dynamicGroupStatuses?: Record<number, { status: "pending" | "running" | "completed" | "failed" | "paused"; error?: string; acceptance?: SingleResult["acceptance"] }>;
}

interface ParallelChainRunInput {
	runtime: PiRuntimeIdentity;
	step: ParallelStep;
	parallelTemplates: string[];
	parallelBehaviors: ResolvedStepBehavior[];
	agents: AgentConfig[];
	stepIndex: number;
	availableModels: ModelInfo[];
	chainDir: string;
	prev: string;
	originalTask: string;
	ctx: ExtensionContext;
	cwd?: string;
	runId: string;
	globalTaskIndex: number;
	sessionDirForIndex: (idx?: number) => string | undefined;
	sessionFileForIndex?: (idx: number, cwd: string) => string | undefined;
	shareEnabled: boolean;
	artifactConfig: ArtifactConfig;
	artifactsDir: string;
	signal?: AbortSignal;
	onUpdate?: (r: AgentToolResult<Details>) => void;
	onControlEvent?: (event: ControlEvent) => void;
	controlConfig: ResolvedControlConfig;
	foregroundControl?: Parameters<typeof createForegroundChild>[0];
	results: SingleResult[];
	allProgress: AgentProgress[];
	outputs: ChainOutputMap;
	trees: TreeRegistry;
	stepCwd?: string;
	chainAgents: string[];
	chainSteps: ChainStep[];
	totalSteps: number;
	dynamicChildren?: ChainExecutionDetailsInput["dynamicChildren"];
	dynamicGroupStatuses?: ChainExecutionDetailsInput["dynamicGroupStatuses"];
	worktreeSetup?: WorktreeSetup;
	maxSubagentDepth: number;
	nestedRoute?: NestedRouteInfo;
	forwardedFlags?: string[];
	projectTrust?: ProjectTrust;
	resolveConfig?: (cwd: string) => ExtensionConfig;
}

function buildChainExecutionDetails(input: ChainExecutionDetailsInput): Details {
	return compactForegroundDetails({
		mode: "chain",
		results: input.results,
		progress: input.includeProgress ? input.allProgress : undefined,
		artifacts: input.allArtifactPaths.length ? { dir: input.artifactsDir, files: input.allArtifactPaths } : undefined,
		chainAgents: input.chainAgents,
		totalSteps: input.totalSteps,
		currentStepIndex: input.currentStepIndex,
		outputs: input.outputs,
		stop: input.stop,
		workflowGraph: buildWorkflowGraphSnapshot({
			runId: input.runId,
			mode: "chain",
			steps: input.chainSteps,
			results: input.results,
			currentStepIndex: input.currentStepIndex,
			currentFlatIndex: input.currentFlatIndex,
			dynamicChildren: input.dynamicChildren,
			dynamicGroupStatuses: input.dynamicGroupStatuses,
		}),
	});
}

function buildChainExecutionErrorResult(message: string, input: ChainExecutionDetailsInput, summaryOptions?: ChainSummaryOptions): ChainExecutionResult {
	const sections: string[] = [];
	if (summaryOptions?.stop) sections.push(buildChainStopSection(summaryOptions.stop));
	if (summaryOptions?.outputs) sections.push(buildChainOutputsSection(summaryOptions.outputs));
	return {
		content: [{ type: "text", text: sections.length ? `${message}\n\n${sections.join("\n\n")}\n` : message }],
		isError: true,
		details: buildChainExecutionDetails(input),
	};
}

function ensureParallelProgressFile(
	chainDir: string,
	progressCreated: boolean,
	parallelBehaviors: ResolvedStepBehavior[],
): boolean {
	if (progressCreated || !parallelBehaviors.some((behavior) => behavior.progress)) {
		return progressCreated;
	}
	writeInitialProgressFile(chainDir);
	return true;
}

function captureParallelWorktreeDiffs(worktreeSetup: WorktreeSetup | undefined, diffsDir: string, agents: string[]): WorktreeDiff[] {
	return worktreeSetup ? diffWorktrees(worktreeSetup, agents, diffsDir) : [];
}

function appendParallelWorktreeSummary(output: string, diffs: WorktreeDiff[]): string {
	if (diffs.length === 0) return output;
	const summary = formatWorktreeDiffSummary(diffs);
	return summary ? `${output}\n\n${summary}` : output;
}

function patchInfoForDiff(diff: WorktreeDiff | undefined): { patchPath?: string; patchError?: string } | undefined {
	if (!diff) return undefined;
	if (diff.captureError) return { patchError: diff.captureError };
	const patchPath = patchPathForDiff(diff);
	return patchPath ? { patchPath } : undefined;
}

async function runParallelChainTasks(input: ParallelChainRunInput): Promise<SingleResult[]> {
	const liveResults: SingleResult[] = input.step.parallel.map((task, index) => {
		const id = createForegroundChild(input.foregroundControl, task.agent, task.label, input.globalTaskIndex + index);
		return {
			id, label: task.label, agent: task.agent, task: task.task ?? "", exitCode: 0, messages: [],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
			progress: {
				id, label: task.label, index: input.globalTaskIndex + index, agent: task.agent, task: task.task ?? "",
				status: "pending", recentTools: [], recentOutput: [], toolCount: 0, tokens: 0, durationMs: 0,
			},
		};
	});
	const concurrency = input.step.concurrency ?? MAX_CONCURRENCY;
	const failFast = input.step.failFast ?? false;
	let aborted = false;

	const parallelResults = await mapConcurrent(
		input.step.parallel,
		concurrency,
		async (task, taskIndex) => {
			const id = liveResults[taskIndex].id;
			const settleResult = (result: SingleResult): SingleResult => {
				const status = result.interrupted ? "interrupted" : result.exitCode === 0 ? "completed" : "failed";
				result.progress = { ...liveResults[taskIndex].progress!, ...result.progress, status, task: result.task, error: result.error };
				liveResults[taskIndex] = result;
				updateForegroundChild(input.foregroundControl, id, { status, sessionFile: result.sessionFile, error: result.error });
				return result;
			};
			if (aborted && failFast) {
				return settleResult({
					id,
					label: task.label,
					agent: task.agent,
					task: "(skipped)",
					exitCode: -1,
					messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
					error: "Skipped due to fail-fast",
				});
			}

			const taskTemplate = input.parallelTemplates[taskIndex] ?? "{previous}";
			const behavior = suppressProgressForReadOnlyTask(input.parallelBehaviors[taskIndex]!, taskTemplate, input.originalTask);
			const templateHasPrevious = taskTemplate.includes("{previous}");
			const { prefix, suffix } = buildChainInstructions(
				behavior,
				input.chainDir,
				false,
				templateHasPrevious ? undefined : input.prev,
			);

			let taskStr: string;
			let taskCwd: string;
			try {
				const cwdTemplate = task.cwd ?? input.stepCwd;
				taskCwd = input.worktreeSetup
					? input.worktreeSetup.worktrees[taskIndex]!.agentCwd
					: resolveChildCwd(input.cwd ?? input.ctx.cwd, cwdTemplate === undefined ? undefined : resolveOutputReferences(cwdTemplate, input.outputs, input.trees));
				taskStr = resolveOutputReferences(taskTemplate, input.outputs, input.trees);
			} catch (error) {
				if (!(error instanceof ChainOutputValidationError)) throw error;
				if (failFast) aborted = true;
				return settleResult({
					id,
					label: task.label,
					agent: task.agent,
					task: taskTemplate,
					exitCode: 1,
					finalOutput: error.message,
					error: error.message,
					messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				});
			}
			taskStr = taskStr.replace(/\{task\}/g, input.originalTask);
			taskStr = taskStr.replace(/\{previous\}/g, input.prev);
			taskStr = taskStr.replace(/\{chain_dir\}/g, input.chainDir);
			const cleanTask = taskStr;
			taskStr = prefix + taskStr + suffix;

			const taskAgentConfig = input.agents.find((agent) => agent.name === task.agent);
			const effectiveModel =
				(task.model ? resolveModelCandidate(task.model, input.availableModels, input.ctx.model?.provider) : null)
				?? resolveModelCandidate(taskAgentConfig?.model, input.availableModels, input.ctx.model?.provider);
			const maxSubagentDepth = resolveChildMaxSubagentDepth(input.maxSubagentDepth, taskAgentConfig?.maxSubagentDepth);

			const outputPath = typeof behavior.output === "string"
				? (path.isAbsolute(behavior.output) ? behavior.output : path.join(input.chainDir, behavior.output))
				: undefined;
			const interruptController = new AbortController();
			if (input.foregroundControl) {
				input.foregroundControl.currentAgent = task.agent;
				input.foregroundControl.currentIndex = input.globalTaskIndex + taskIndex;
				input.foregroundControl.currentActivityState = undefined;
				input.foregroundControl.updatedAt = Date.now();
			}

			const structuredRuntime = task.outputSchema
				? createStructuredOutputRuntime(task.outputSchema, path.join(input.chainDir, "structured-output"))
				: undefined;
			liveResults[taskIndex] = { ...liveResults[taskIndex], task: taskStr, progress: { ...liveResults[taskIndex].progress!, task: taskStr, status: "running" } };
			updateForegroundChild(input.foregroundControl, id, { status: "running" });
			const unregister = registerForegroundInterrupt(input.foregroundControl, id, () => {
				if (interruptController.signal.aborted) return false;
				interruptController.abort();
				return true;
			});
			const result = await runSync(input.ctx.cwd, input.agents, task.agent, taskStr, {
				onBackend: (backend) => setForegroundBackend(input.foregroundControl, id, backend),
				id,
				label: task.label,
				runtime: input.runtime,
				cwd: taskCwd,
				executionBackend: input.resolveConfig?.(taskCwd).executionBackend,
				signal: input.signal,
				interruptSignal: interruptController.signal,
				runId: input.runId,
				index: input.globalTaskIndex + taskIndex,
				sessionDir: input.sessionDirForIndex(input.globalTaskIndex + taskIndex),
				sessionFile: input.sessionFileForIndex?.(input.globalTaskIndex + taskIndex, taskCwd),
				share: input.shareEnabled,
				artifactsDir: input.artifactConfig.enabled ? input.artifactsDir : undefined,
				artifactConfig: input.artifactConfig,
				outputPath,
				outputMode: behavior.outputMode,
				maxSubagentDepth,
				controlConfig: input.controlConfig,
				onControlEvent: input.onControlEvent,
				nestedRoute: input.nestedRoute,
				modelOverride: effectiveModel,
				settings: task.settings,
				availableModels: input.availableModels,
				preferredModelProvider: input.ctx.model?.provider,
				uncredentialedProviders: listUncredentialedProviders(input.ctx.modelRegistry),
				parentModel: parentModelFullId(input.ctx.model),
				parentThinking: input.ctx.thinkingLevel,
				parentSessionLabel: resolveSessionLabel(input.ctx.sessionManager),
				parentSessionId: input.ctx.sessionManager.getSessionId(),
				skills: behavior.skills === false ? [] : behavior.skills,
				structuredOutput: structuredRuntime,
				acceptance: task.acceptance,
				acceptanceContext: { mode: "chain" },
				forwardedFlags: input.forwardedFlags,
				projectTrust: input.projectTrust,
				onUpdate: (progressUpdate) => {
						updateForegroundChild(input.foregroundControl, id, { status: "running" }, progressUpdate.details?.progress?.[0]);
						const stepResults = progressUpdate.details?.results || [];
						const stepProgress = progressUpdate.details?.progress || [];
						if (input.foregroundControl && stepProgress.length > 0) {
							const current = stepProgress[0];
							input.foregroundControl.currentAgent = task.agent;
							input.foregroundControl.currentIndex = input.globalTaskIndex + taskIndex;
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
						liveResults[taskIndex] = {
							...liveResults[taskIndex], ...stepResults[0],
							progress: stepProgress[0] ?? stepResults[0]?.progress ?? liveResults[taskIndex].progress,
						};
						const mergedResults = input.results.concat(liveResults);
						const mergedProgress = input.allProgress.concat(liveResults.map((result) => result.progress!));
						input.onUpdate?.({
							...progressUpdate,
							details: {
								mode: "chain",
								results: mergedResults,
								progress: mergedProgress,
								controlEvents: progressUpdate.details?.controlEvents,
								chainAgents: input.chainAgents,
								totalSteps: input.totalSteps,
								currentStepIndex: input.stepIndex,
								outputs: input.outputs,
								workflowGraph: buildWorkflowGraphSnapshot({
									runId: input.runId,
									mode: "chain",
									steps: input.chainSteps,
									results: mergedResults,
									stepStatuses: mergedResults.map((result) => result.progress ?? {}),
									currentStepIndex: input.stepIndex,
									currentFlatIndex: input.globalTaskIndex + taskIndex,
									dynamicChildren: input.dynamicChildren,
									dynamicGroupStatuses: input.dynamicGroupStatuses,
								}),
							},
						});
					},
			}).then(settleResult, (error) => {
				updateForegroundChild(input.foregroundControl, id, { status: "failed" });
				throw error;
			}).finally(() => {
				unregister();
			});

			if (result.exitCode !== 0 && !result.interrupted && failFast) {
				aborted = true;
			}
			recordRun(task.agent, cleanTask, result.exitCode, result.progressSummary?.durationMs ?? 0);
			return result;
		},
	);

	return parallelResults;
}

interface ChainExecutionParams {
	runtime: PiRuntimeIdentity;
	chain: ChainStep[];
	task?: string;
	agents: AgentConfig[];
	ctx: ExtensionContext;
	signal?: AbortSignal;
	runId: string;
	cwd?: string;
	shareEnabled: boolean;
	sessionDirForIndex: (idx?: number) => string | undefined;
	sessionFileForIndex?: (idx: number, cwd: string) => string | undefined;
	artifactsDir: string;
	artifactConfig: ArtifactConfig;
	includeProgress?: boolean;
	clarify?: boolean;
	onUpdate?: (r: AgentToolResult<Details>) => void;
	onControlEvent?: (event: ControlEvent) => void;
	controlConfig: ResolvedControlConfig;
	foregroundControl?: Parameters<typeof createForegroundChild>[0];
	chainSkills?: string[];
	chainDir?: string;
	dynamicFanoutMaxItems?: number;
	maxSubagentDepth: number;
	nestedRoute?: NestedRouteInfo;
	worktreeSetupHook?: string;
	worktreeSetupHookTimeoutMs?: number;
	worktreeTeardownHook?: string;
	worktreeTeardownHookTimeoutMs?: number;
	forwardedFlags?: string[];
	projectTrust?: ProjectTrust;
	resolveConfig?: (cwd: string) => ExtensionConfig;
}

interface ChainExecutionResult {
	content: Array<{ type: "text"; text: string }>;
	details: Details;
	isError?: boolean;
	/** User requested async execution via TUI - caller should dispatch to executeAsyncChain */
	requestedAsync?: {
		chain: ChainStep[];
		chainSkills: string[];
	};
}

/**
 * Execute a chain of subagent steps
 */
export async function executeChain(params: ChainExecutionParams): Promise<ChainExecutionResult> {
	const {
		chain: chainSteps,
		agents,
		ctx,
		signal,
		runId,
		cwd,
		shareEnabled,
		sessionDirForIndex,
		sessionFileForIndex,
		artifactsDir,
		artifactConfig,
		includeProgress,
		clarify,
		onUpdate,
		onControlEvent,
		controlConfig,
		foregroundControl,
		chainSkills: chainSkillsParam,
		chainDir: chainDirBase,
	} = params;
	const chainSkills = chainSkillsParam ?? [];

	const results: SingleResult[] = [];
	const outputs: ChainOutputMap = {};
	const chainHasStopOn = chainSteps.some((step) => step.stopOn !== undefined);
	const outputLog: ChainTaskOutputEntry[] = [];
	let stopRecord: StopRecord | undefined;
	const summaryOptions = (): ChainSummaryOptions | undefined =>
		chainHasStopOn ? { ...(stopRecord ? { stop: stopRecord } : {}), outputs: outputLog } : undefined;
	const failureSummaryOptions = (): ChainSummaryOptions | undefined => stopRecord ? summaryOptions() : undefined;
	const logTaskOutput = (stepIndex: number, taskIndex: number, result: SingleResult, as?: string, label?: string) => {
		outputLog.push({
			stepIndex, taskIndex, agent: result.agent,
			...(result.interrupted ? { interrupted: true } : {}),
			...(as ? { as } : {}), ...(label ? { label } : {}),
			text: getSingleResultOutput(result),
			...(result.structuredOutput !== undefined ? { structured: result.structuredOutput } : {}),
			exitCode: result.exitCode, ...(result.error ? { error: result.error } : {}),
		});
	};
	const dynamicChildren: ChainExecutionDetailsInput["dynamicChildren"] = {};
	const dynamicGroupStatuses: ChainExecutionDetailsInput["dynamicGroupStatuses"] = {};
	const allProgress: AgentProgress[] = [];
	const allArtifactPaths: ArtifactPaths[] = [];

	const chainAgents: string[] = chainSteps.map((step) =>
		isParallelStep(step)
			? `[${step.parallel.map((t) => t.agent).join("+")}]`
			: isDynamicParallelStep(step)
				? `expand:${step.parallel.agent}`
			: (step as SequentialStep).agent,
	);
	const totalSteps = chainSteps.length;

	const makeDetailsInput = (overrides: Pick<Partial<ChainExecutionDetailsInput>, "currentStepIndex" | "currentFlatIndex"> = {}): ChainExecutionDetailsInput => ({
		results,
		...(includeProgress !== undefined ? { includeProgress } : {}),
		allProgress,
		allArtifactPaths,
		artifactsDir,
		chainAgents,
		chainSteps,
		totalSteps,
		runId,
		outputs,
		dynamicChildren,
		dynamicGroupStatuses,
		stop: stopRecord,
		...overrides,
	});

	const firstStep = chainSteps[0]!;
	const originalTask = params.task
		?? (isParallelStep(firstStep)
			? firstStep.parallel[0]!.task!
			: isDynamicParallelStep(firstStep)
				? firstStep.parallel.task!
				: (firstStep as SequentialStep).task!);
	try {
		validateChainOutputBindings(chainSteps, { maxItems: params.dynamicFanoutMaxItems });
	} catch (error) {
		if (error instanceof ChainOutputValidationError) {
			return {
				content: [{ type: "text", text: error.message }],
				isError: true,
				details: buildChainExecutionDetails(makeDetailsInput()),
			};
		}
		throw error;
	}

	const chainDir = createChainDir(runId, chainDirBase);
	const trees = new TreeRegistry(chainDir);
	const hasParallelSteps = chainSteps.some((step) => isParallelStep(step) || isDynamicParallelStep(step));
	let templates: ResolvedTemplates = resolveChainTemplates(chainSteps);
	const shouldClarify = clarify === true && ctx.hasUI && !hasParallelSteps;
	let tuiBehaviorOverrides: (BehaviorOverride | undefined)[] | undefined;
	const availableModels: ModelInfo[] = ctx.modelRegistry.getAvailable().map(toModelInfo);
	const availableSkills = discoverAvailableSkills(cwd ?? ctx.cwd);

	if (shouldClarify) {
		const seqSteps = chainSteps as SequentialStep[];
		const agentConfigs: AgentConfig[] = [];
		for (const step of seqSteps) {
			const config = agents.find((a) => a.name === step.agent);
			if (!config) {
				removeChainDir(chainDir);
				return {
					content: [{ type: "text", text: `Unknown agent: ${step.agent}` }],
					isError: true,
					details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: seqSteps.indexOf(step) })),
				};
			}
			agentConfigs.push(config);
		}

		const stepOverrides: StepOverrides[] = seqSteps.map((step) => ({
			output: step.output,
			outputMode: step.outputMode,
			reads: step.reads,
			progress: step.progress,
			skills: normalizeSkillInput(step.skill),
			model: step.model,
		}));

		const resolvedBehaviors = agentConfigs.map((config, i) =>
			resolveStepBehavior(config, stepOverrides[i]!, chainSkills),
		);
		const flatTemplates = templates as string[];
		// Seed what dispatch will resolve so the screen shows it and the thinking selector is enabled;
		// untouched steps still reach runSync with no override and inherit there.
		const parentModel = parentModelFullId(ctx.model);
		const seededBehaviors = resolvedBehaviors.map((behavior, i) => {
			const model = behavior.model ?? parentModel;
			if (!model) return behavior;
			return { ...behavior, model: applyThinkingSuffix(model, agentConfigs[i]!.thinking ?? ctx.thinkingLevel) };
		});

		const result = await ctx.ui.custom<ChainClarifyResult>(
			(tui, theme, _kb, done) =>
				new ChainClarifyComponent(
					tui,
					theme,
					agentConfigs,
					flatTemplates,
					originalTask,
					chainDir,
					seededBehaviors,
					availableModels,
					ctx.model?.provider,
					availableSkills,
					done,
				),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: 84, maxHeight: "80%" },
			},
		);

		if (!result || !result.confirmed) {
			removeChainDir(chainDir);
			return {
				content: [{ type: "text", text: "Chain cancelled" }],
				details: buildChainExecutionDetails(makeDetailsInput()),
			};
		}

		if (result.runInBackground) {
			removeChainDir(chainDir);
			const updatedChain: ChainStep[] = chainSteps.map((step, i) => {
				if (isParallelStep(step)) return step;
				const override = result.behaviorOverrides[i];
				return {
					...step,
					task: result.templates[i]!,
					...(override?.model ? { model: override.model } : {}),
					...(override?.output !== undefined ? { output: override.output } : {}),
					...("outputMode" in step && step.outputMode !== undefined ? { outputMode: step.outputMode } : {}),
					...(override?.reads !== undefined ? { reads: override.reads } : {}),
					...(override?.progress !== undefined ? { progress: override.progress } : {}),
					...(override?.skills !== undefined ? { skill: override.skills } : {}),
				};
			});
			return {
				content: [{ type: "text", text: "Launching in background..." }],
				details: buildChainExecutionDetails(makeDetailsInput()),
				requestedAsync: { chain: updatedChain, chainSkills },
			};
		}

		templates = result.templates;
		tuiBehaviorOverrides = result.behaviorOverrides;
	}

	let prev = "";
	let globalTaskIndex = 0;
	let progressCreated = false;

	try {
		for (let stepIndex = 0; stepIndex < chainSteps.length; stepIndex++) {
			if (foregroundControl?.stopping || stoppingAncestor(params.nestedRoute, runId)) {
				return {
					content: [{ type: "text", text: `Chain paused before step ${stepIndex + 1}; the run is stopping.` }],
					details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex })),
				};
			}
			const step = chainSteps[stepIndex]!;
			const stepTemplates = templates[stepIndex]!;

			if (isParallelStep(step)) {
				const parallelTemplates = stepTemplates as string[];
				const parallelCwd = resolveChildCwd(cwd ?? ctx.cwd, step.cwd === undefined ? undefined : resolveOutputReferences(step.cwd, outputs, trees));
				let worktreeSetup: WorktreeSetup | undefined;
				if (step.worktree) {
					const groupConfig = params.resolveConfig?.(parallelCwd) ?? params;
					const resolvedTasks = step.parallel.map((task) => ({ ...task, cwd: task.cwd === undefined ? undefined : resolveOutputReferences(task.cwd, outputs, trees) }));
					const worktreeTaskCwdConflict = findWorktreeTaskCwdConflict(resolvedTasks, parallelCwd);
					if (worktreeTaskCwdConflict) {
						return buildChainExecutionErrorResult(
							`parallel chain step ${stepIndex + 1}: ${formatWorktreeTaskCwdConflict(worktreeTaskCwdConflict, parallelCwd)}`,
							makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }),
						failureSummaryOptions(),
						);
					}
					try {
						worktreeSetup = createWorktrees(parallelCwd, `${runId}-s${stepIndex}`, step.parallel.length, {
							agents: step.parallel.map((task) => task.agent),
							setupHook: groupConfig.worktreeSetupHook
								? { hookPath: groupConfig.worktreeSetupHook, timeoutMs: groupConfig.worktreeSetupHookTimeoutMs }
								: undefined,
							teardownHook: groupConfig.worktreeTeardownHook
								? { hookPath: groupConfig.worktreeTeardownHook, timeoutMs: groupConfig.worktreeTeardownHookTimeoutMs }
								: undefined,
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return buildChainExecutionErrorResult(message, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
					}
				}

				try {
					const agentNames = step.parallel.map((task) => task.agent);
					const parallelBehaviors = resolveParallelBehaviors(step.parallel, agents, stepIndex, chainSkills)
						.map((behavior, taskIndex) => suppressProgressForReadOnlyTask(behavior, parallelTemplates[taskIndex] ?? step.parallel[taskIndex]?.task, originalTask));
					for (let taskIndex = 0; taskIndex < step.parallel.length; taskIndex++) {
						const behavior = parallelBehaviors[taskIndex]!;
						const outputPath = typeof behavior.output === "string"
							? (path.isAbsolute(behavior.output) ? behavior.output : path.join(chainDir, behavior.output))
							: undefined;
						const validationError = validateFileOnlyOutputMode(behavior.outputMode, outputPath, `Parallel chain step ${stepIndex + 1} task ${taskIndex + 1} (${step.parallel[taskIndex]!.agent})`);
						if (validationError) return buildChainExecutionErrorResult(validationError, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex + taskIndex }), failureSummaryOptions());
					}
					progressCreated = ensureParallelProgressFile(chainDir, progressCreated, parallelBehaviors);
					createParallelDirs(chainDir, stepIndex, step.parallel.length, agentNames);

					const parallelResults = await runParallelChainTasks({
						runtime: params.runtime,
						step,
						parallelTemplates,
						parallelBehaviors,
						agents,
						stepIndex,
						availableModels,
						chainDir,
						prev,
						originalTask,
						ctx,
						cwd,
						runId,
						globalTaskIndex,
						forwardedFlags: params.forwardedFlags,
						projectTrust: params.projectTrust,
						resolveConfig: params.resolveConfig,
						sessionDirForIndex,
						sessionFileForIndex,
						shareEnabled,
						artifactConfig,
						artifactsDir,
						signal,
						onUpdate,
						results,
						allProgress,
						outputs,
						trees,
						stepCwd: parallelCwd,
						chainAgents,
						chainSteps,
						totalSteps,
						dynamicChildren,
						dynamicGroupStatuses,
						controlConfig,
						onControlEvent,
						foregroundControl,
						nestedRoute: params.nestedRoute,
						worktreeSetup,
						maxSubagentDepth: params.maxSubagentDepth,
					});
					globalTaskIndex += step.parallel.length;

					for (const result of parallelResults) {
						results.push(result);
						if (result.progress) allProgress.push(result.progress);
						if (result.artifactPaths) allArtifactPaths.push(result.artifactPaths);
					}
					const interruptedIndexInStep = parallelResults.findIndex((result) => result.interrupted);
					const interrupted = interruptedIndexInStep >= 0 ? parallelResults[interruptedIndexInStep] : undefined;
					const targetedStopsOnly = interrupted && stoppedChildrenOnly(foregroundControl, parallelResults);
					if (interrupted && !targetedStopsOnly) {
						return {
							content: [{ type: "text", text: `Chain paused after interrupt at step ${stepIndex + 1} (${interrupted.agent}). Waiting for explicit next action.` + formatInterruptedCleanup(results) }],
							details: buildChainExecutionDetails(makeDetailsInput({
								currentStepIndex: stepIndex,
								currentFlatIndex: globalTaskIndex - step.parallel.length + interruptedIndexInStep,
							})),
						};
					}

					const diffs = captureParallelWorktreeDiffs(worktreeSetup, path.join(chainDir, "worktree-diffs", `step-${stepIndex}`), agentNames);
					for (let taskIndex = 0; taskIndex < parallelResults.length; taskIndex++) {
						const result = parallelResults[taskIndex]!;
						const task = step.parallel[taskIndex];
						logTaskOutput(stepIndex, taskIndex, result, task?.as, task?.label);
						if (task?.as && result.exitCode === 0 && !result.interrupted) outputs[task.as] = outputEntryFromResult(result, stepIndex, {
							...patchInfoForDiff(diffs[taskIndex]),
							...(worktreeSetup ? { taskIndex, baseCommit: worktreeSetup.baseCommit, repoCwd: worktreeSetup.cwd } : {}),
						});
					}
					if (step.stopOn) {
						const matches = evaluateStopCondition(step.stopOn, stepIndex, parallelResults.map((result, i) => ({
							agent: result.agent, as: step.parallel[i]?.as, label: step.parallel[i]?.label, exitCode: result.exitCode, structuredOutput: result.structuredOutput,
						})));
						if (matches.length > 0) stopRecord = buildStopRecord(step.stopOn, stepIndex, matches);
					}
					const failures = parallelResults
						.map((result, originalIndex) => ({ ...result, originalIndex }))
						.filter((result) => result.interrupted || (result.exitCode !== 0 && result.exitCode !== -1));
					if (failures.length > 0) {
						const failureSummary = failures
							.map((failure) => `- Task ${failure.originalIndex + 1} (${failure.agent}): ${failure.interrupted ? "interrupted" : failure.error || "failed"}`)
							.join("\n");
						const errorMsg = `Parallel step ${stepIndex + 1} failed:\n${failureSummary}` + (targetedStopsOnly ? formatInterruptedCleanup(results) : "");
						const summary = buildChainSummary(chainSteps, results, chainDir, "failed", {
							index: stepIndex,
							error: errorMsg,
						}, targetedStopsOnly ? { ...(stopRecord ? { stop: stopRecord } : {}), outputs: outputLog } : failureSummaryOptions());
						return {
							content: [{ type: "text", text: targetedStopsOnly ? appendParallelWorktreeSummary(summary, diffs) : summary }],
							isError: true,
							details: buildChainExecutionDetails(makeDetailsInput({
								currentStepIndex: stepIndex,
								currentFlatIndex: globalTaskIndex - step.parallel.length + failures[0]!.originalIndex,
							})),
						};
					}

					const taskResults: ParallelTaskResult[] = parallelResults.map((result, i) => {
						const outputTarget = parallelBehaviors[i]?.output;
						const outputTargetPath = typeof outputTarget === "string"
							? (path.isAbsolute(outputTarget) ? outputTarget : path.join(chainDir, outputTarget))
							: undefined;
						return {
							agent: result.agent,
							taskIndex: i,
							output: getSingleResultOutput(result),
							exitCode: result.exitCode,
							error: result.error,
							outputTargetPath,
							outputTargetExists: outputTargetPath ? fs.existsSync(outputTargetPath) : undefined,
						};
					});
					prev = aggregateParallelOutputs(taskResults);
					prev = appendParallelWorktreeSummary(prev, diffs);
					if (stopRecord) {
						return {
							content: [{ type: "text", text: buildChainSummary(chainSteps, results, chainDir, "stopped", undefined, summaryOptions()) }],
							details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex })),
						};
					}

				} finally {
					if (worktreeSetup) cleanupWorktrees(worktreeSetup);
				}
			} else if (isDynamicParallelStep(step)) {
				let materialized: ReturnType<typeof materializeDynamicParallelStep>;
				try {
					materialized = materializeDynamicParallelStep(step, outputs, stepIndex, { maxItems: params.dynamicFanoutMaxItems });
				} catch (error) {
					const message = error instanceof DynamicFanoutError ? error.message : error instanceof Error ? error.message : String(error);
					dynamicGroupStatuses[stepIndex] = { status: "failed", error: message };
					return buildChainExecutionErrorResult(message, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
				}

				dynamicChildren[stepIndex] = materialized.items.map((item, itemIndex) => ({
					agent: step.parallel.agent,
					label: materialized.parallel[itemIndex]?.label,
					flatIndex: globalTaskIndex + itemIndex,
					itemKey: item.key,
					structured: Boolean(step.parallel.outputSchema),
				}));

				if (materialized.parallel.length === 0) {
					const collection: DynamicCollectedResult[] = [];
					outputs[step.collect.as] = {
						text: JSON.stringify(collection),
						structured: collection,
						agent: step.parallel.agent,
						stepIndex,
					};
					try {
						validateDynamicCollection(step.collect.outputSchema, collection);
					} catch (error) {
						const message = error instanceof DynamicFanoutError ? error.message : error instanceof Error ? error.message : String(error);
						dynamicGroupStatuses[stepIndex] = { status: "failed", error: message };
						return buildChainExecutionErrorResult(message, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
					}
					dynamicGroupStatuses[stepIndex] = { status: "completed" };
					if (step.acceptance !== undefined) {
						const effectiveGroupAcceptance = resolveEffectiveAcceptance({
							explicit: step.acceptance,
							agentName: step.parallel.agent,
							task: step.parallel.task ?? originalTask,
							mode: "chain",
							dynamicGroup: true,
						});
						const groupAcceptance = await evaluateAcceptance({
							acceptance: effectiveGroupAcceptance,
							output: "",
							report: aggregateAcceptanceReport({
								results: [],
								notes: "Dynamic fanout produced 0 results.",
							}),
							cwd: cwd ?? ctx.cwd,
						});
						dynamicGroupStatuses[stepIndex].acceptance = groupAcceptance;
						const groupAcceptanceFailure = acceptanceFailureMessage(groupAcceptance);
						if (groupAcceptanceFailure) {
							dynamicGroupStatuses[stepIndex] = { status: "failed", error: groupAcceptanceFailure, acceptance: groupAcceptance };
							return buildChainExecutionErrorResult(groupAcceptanceFailure, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
						}
					}
					prev = "Dynamic fanout produced 0 results.";
					continue;
				}

				const dynamicParallelStep: ParallelStep = {
					parallel: materialized.parallel,
					concurrency: step.concurrency,
					failFast: step.failFast,
				};
				const parallelTemplates = materialized.parallel.map((task) => task.task ?? "{previous}");
				const parallelBehaviors = resolveParallelBehaviors(dynamicParallelStep.parallel, agents, stepIndex, chainSkills)
					.map((behavior, taskIndex) => suppressProgressForReadOnlyTask(behavior, parallelTemplates[taskIndex] ?? dynamicParallelStep.parallel[taskIndex]?.task, originalTask));

				for (let taskIndex = 0; taskIndex < dynamicParallelStep.parallel.length; taskIndex++) {
					const behavior = parallelBehaviors[taskIndex]!;
					const outputPath = typeof behavior.output === "string"
						? (path.isAbsolute(behavior.output) ? behavior.output : path.join(chainDir, behavior.output))
						: undefined;
					const validationError = validateFileOnlyOutputMode(behavior.outputMode, outputPath, `Dynamic chain step ${stepIndex + 1} item ${taskIndex + 1} (${dynamicParallelStep.parallel[taskIndex]!.agent})`);
					if (validationError) {
						dynamicGroupStatuses[stepIndex] = { status: "failed", error: validationError };
						return buildChainExecutionErrorResult(validationError, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex + taskIndex }), failureSummaryOptions());
					}
				}

				progressCreated = ensureParallelProgressFile(chainDir, progressCreated, parallelBehaviors);
				createParallelDirs(chainDir, stepIndex, dynamicParallelStep.parallel.length, dynamicParallelStep.parallel.map((task) => task.agent));
				const parallelResults = await runParallelChainTasks({
					runtime: params.runtime,
					step: dynamicParallelStep,
					parallelTemplates,
					parallelBehaviors,
					agents,
					stepIndex,
					availableModels,
					chainDir,
					prev,
					originalTask,
					ctx,
					cwd,
					runId,
					globalTaskIndex,
					forwardedFlags: params.forwardedFlags,
					projectTrust: params.projectTrust,
					resolveConfig: params.resolveConfig,
					sessionDirForIndex,
					sessionFileForIndex,
					shareEnabled,
					artifactConfig,
					artifactsDir,
					signal,
					onUpdate,
					results,
					allProgress,
					outputs,
					trees,
					chainAgents,
					chainSteps,
					totalSteps,
					dynamicChildren,
					dynamicGroupStatuses,
					controlConfig,
					onControlEvent,
					foregroundControl,
					nestedRoute: params.nestedRoute,
					maxSubagentDepth: params.maxSubagentDepth,
				});
				globalTaskIndex += dynamicParallelStep.parallel.length;

				for (const result of parallelResults) {
					results.push(result);
					if (result.progress) allProgress.push(result.progress);
					if (result.artifactPaths) allArtifactPaths.push(result.artifactPaths);
				}
				const collected = collectDynamicResults(step, materialized.items, parallelResults);
				const interruptedIndexInStep = parallelResults.findIndex((result) => result.interrupted);
				const interrupted = interruptedIndexInStep >= 0 ? parallelResults[interruptedIndexInStep] : undefined;
				const targetedStopsOnly = interrupted && stoppedChildrenOnly(foregroundControl, parallelResults);
				if (interrupted && !targetedStopsOnly) {
					return {
						content: [{ type: "text", text: `Chain paused after interrupt at step ${stepIndex + 1} (${interrupted.agent}). Waiting for explicit next action.` + formatInterruptedCleanup(results) }],
						details: buildChainExecutionDetails(makeDetailsInput({
							currentStepIndex: stepIndex,
							currentFlatIndex: globalTaskIndex - dynamicParallelStep.parallel.length + interruptedIndexInStep,
						})),
					};
				}
				for (let taskIndex = 0; taskIndex < parallelResults.length; taskIndex++) {
					const result = parallelResults[taskIndex]!;
					const task = materialized.parallel[taskIndex];
					logTaskOutput(stepIndex, taskIndex, result, undefined, task?.label);
				}
				if (step.stopOn) {
					const matches = evaluateStopCondition(step.stopOn, stepIndex, parallelResults.map((result, i) => ({
						agent: result.agent, label: materialized.parallel[i]?.label, exitCode: result.exitCode, structuredOutput: result.structuredOutput,
					})));
					if (matches.length > 0) stopRecord = buildStopRecord(step.stopOn, stepIndex, matches);
				}
				outputs[step.collect.as] = {
					text: JSON.stringify(collected),
					structured: collected,
					agent: step.parallel.agent,
					stepIndex,
				};
				const failures = parallelResults
					.map((result, originalIndex) => ({ ...result, originalIndex }))
					.filter((result) => result.interrupted || (result.exitCode !== 0 && result.exitCode !== -1));
				if (failures.length > 0) {
					const failureSummary = failures
						.map((failure) => `- Item ${failure.originalIndex + 1} (${failure.agent}, key ${materialized.items[failure.originalIndex]?.key ?? failure.originalIndex}): ${failure.interrupted ? "interrupted" : failure.error || "failed"}`)
						.join("\n");
					const errorMsg = `Dynamic step ${stepIndex + 1} failed:\n${failureSummary}` + (targetedStopsOnly ? formatInterruptedCleanup(results) : "");
					dynamicGroupStatuses[stepIndex] = { status: "failed", error: errorMsg };
					const summary = buildChainSummary(chainSteps, results, chainDir, "failed", {
						index: stepIndex,
						error: errorMsg,
					}, targetedStopsOnly ? { ...(stopRecord ? { stop: stopRecord } : {}), outputs: outputLog } : failureSummaryOptions());
					return {
						content: [{ type: "text", text: summary }],
						isError: true,
						details: buildChainExecutionDetails(makeDetailsInput({
							currentStepIndex: stepIndex,
							currentFlatIndex: globalTaskIndex - dynamicParallelStep.parallel.length + failures[0]!.originalIndex,
						})),
					};
				}
				try {
					validateDynamicCollection(step.collect.outputSchema, collected);
				} catch (error) {
					const message = error instanceof DynamicFanoutError ? error.message : error instanceof Error ? error.message : String(error);
					dynamicGroupStatuses[stepIndex] = { status: "failed", error: message };
					return buildChainExecutionErrorResult(
						stopRecord ? buildChainSummary(chainSteps, results, chainDir, "failed", { index: stepIndex, error: message }, failureSummaryOptions()) : message,
						makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex - dynamicParallelStep.parallel.length }),
					);
				}
				dynamicGroupStatuses[stepIndex] = { status: "completed" };
				const effectiveGroupAcceptance = resolveEffectiveAcceptance({
					explicit: step.acceptance,
					agentName: step.parallel.agent,
					task: step.parallel.task ?? originalTask,
					mode: "chain",
					dynamicGroup: true,
				});
				const groupAcceptance = await evaluateAcceptance({
					acceptance: effectiveGroupAcceptance,
					output: "",
					report: aggregateAcceptanceReport({
						results: parallelResults,
						notes: `Dynamic fanout collected ${collected.length} result(s) into ${step.collect.as}.`,
					}),
					cwd: cwd ?? ctx.cwd,
				});
				dynamicGroupStatuses[stepIndex].acceptance = groupAcceptance;
				const groupAcceptanceFailure = acceptanceFailureMessage(groupAcceptance);
				if (groupAcceptanceFailure) {
					dynamicGroupStatuses[stepIndex] = { status: "failed", error: groupAcceptanceFailure, acceptance: groupAcceptance };
					return buildChainExecutionErrorResult(
						stopRecord ? buildChainSummary(chainSteps, results, chainDir, "failed", { index: stepIndex, error: groupAcceptanceFailure }, failureSummaryOptions()) : groupAcceptanceFailure,
						makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex - dynamicParallelStep.parallel.length }),
					);
				}
				const taskResults: ParallelTaskResult[] = parallelResults.map((result, i) => ({
					agent: result.agent,
					taskIndex: i,
					output: getSingleResultOutput(result),
					exitCode: result.exitCode,
					error: result.error,
				}));
				prev = aggregateParallelOutputs(taskResults, (i, agent) => `=== Dynamic Item ${i + 1} (${agent}, key ${materialized.items[i]?.key ?? i}) ===`);
				if (stopRecord) {
					return {
						content: [{ type: "text", text: buildChainSummary(chainSteps, results, chainDir, "stopped", undefined, summaryOptions()) }],
						details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex })),
					};
				}
			} else {
				const seqStep = step as SequentialStep;
				const stepTemplate = stepTemplates as string;

				const agentConfig = agents.find((a) => a.name === seqStep.agent);
				if (!agentConfig) {
					removeChainDir(chainDir);
					return {
						content: [{ type: "text", text: `Unknown agent: ${seqStep.agent}` }],
						isError: true,
						details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex })),
					};
				}

				const tuiOverride = tuiBehaviorOverrides?.[stepIndex];
				const stepOverride: StepOverrides = {
					output: tuiOverride?.output !== undefined ? tuiOverride.output : seqStep.output,
					outputMode: seqStep.outputMode,
					reads: tuiOverride?.reads !== undefined ? tuiOverride.reads : seqStep.reads,
					progress: tuiOverride?.progress !== undefined ? tuiOverride.progress : seqStep.progress,
					skills:
						tuiOverride?.skills !== undefined
							? tuiOverride.skills
							: normalizeSkillInput(seqStep.skill),
				};
				const behavior = suppressProgressForReadOnlyTask(resolveStepBehavior(agentConfig, stepOverride, chainSkills), stepTemplate, originalTask);

				const isFirstProgress = behavior.progress && !progressCreated;
				if (isFirstProgress) {
					progressCreated = true;
				}

				const templateHasPrevious = stepTemplate.includes("{previous}");
				const { prefix, suffix } = buildChainInstructions(
					behavior,
					chainDir,
					isFirstProgress,
					templateHasPrevious ? undefined : prev,
				);

				let stepTask: string;
				let stepCwd: string;
				try {
					stepCwd = resolveChildCwd(cwd ?? ctx.cwd, seqStep.cwd === undefined ? undefined : resolveOutputReferences(seqStep.cwd, outputs, trees));
					stepTask = resolveOutputReferences(stepTemplate, outputs, trees);
				} catch (error) {
					if (!(error instanceof ChainOutputValidationError)) throw error;
					return buildChainExecutionErrorResult(error.message, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
				}
				stepTask = stepTask.replace(/\{task\}/g, originalTask);
				stepTask = stepTask.replace(/\{previous\}/g, prev);
				stepTask = stepTask.replace(/\{chain_dir\}/g, chainDir);
				const cleanTask = stepTask;
				stepTask = prefix + stepTask + suffix;

				const effectiveModel =
					tuiOverride?.model
					?? (seqStep.model ? resolveModelCandidate(seqStep.model, availableModels, ctx.model?.provider) : null)
					?? resolveModelCandidate(agentConfig.model, availableModels, ctx.model?.provider);

				const outputPath = typeof behavior.output === "string"
					? (path.isAbsolute(behavior.output) ? behavior.output : path.join(chainDir, behavior.output))
					: undefined;
				const validationError = validateFileOnlyOutputMode(behavior.outputMode, outputPath, `Chain step ${stepIndex + 1} (${seqStep.agent})`);
				if (validationError) {
					return buildChainExecutionErrorResult(validationError, makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex }), failureSummaryOptions());
				}
				const maxSubagentDepth = resolveChildMaxSubagentDepth(params.maxSubagentDepth, agentConfig.maxSubagentDepth);
				const interruptController = new AbortController();
				if (foregroundControl) {
					foregroundControl.currentAgent = seqStep.agent;
					foregroundControl.currentIndex = globalTaskIndex;
					foregroundControl.currentActivityState = undefined;
					foregroundControl.updatedAt = Date.now();
				}

				const structuredRuntime = seqStep.outputSchema
					? createStructuredOutputRuntime(seqStep.outputSchema, path.join(chainDir, "structured-output"))
					: undefined;
				const id = createForegroundChild(foregroundControl, seqStep.agent, seqStep.label, globalTaskIndex);
				updateForegroundChild(foregroundControl, id, { status: "running" });
				const unregister = registerForegroundInterrupt(foregroundControl, id, () => {
					if (interruptController.signal.aborted) return false;
					interruptController.abort();
					return true;
				});
				const r = await runSync(ctx.cwd, agents, seqStep.agent, stepTask, {
					onBackend: (backend) => setForegroundBackend(foregroundControl, id, backend),
					id,
					label: seqStep.label,
					runtime: params.runtime,
					cwd: stepCwd,
					executionBackend: params.resolveConfig?.(stepCwd).executionBackend,
					signal,
					interruptSignal: interruptController.signal,
					runId,
					index: globalTaskIndex,
					sessionDir: sessionDirForIndex(globalTaskIndex),
					sessionFile: sessionFileForIndex?.(globalTaskIndex, stepCwd),
					share: shareEnabled,
					artifactsDir: artifactConfig.enabled ? artifactsDir : undefined,
					artifactConfig,
					outputPath,
					outputMode: behavior.outputMode,
					forwardedFlags: params.forwardedFlags,
					projectTrust: params.projectTrust,
					maxSubagentDepth,
					controlConfig,
					onControlEvent,
					nestedRoute: params.nestedRoute,
					modelOverride: effectiveModel,
					settings: seqStep.settings,
					availableModels,
					preferredModelProvider: ctx.model?.provider,
					uncredentialedProviders: listUncredentialedProviders(ctx.modelRegistry),
					parentModel: parentModelFullId(ctx.model),
					parentThinking: ctx.thinkingLevel,
					parentSessionLabel: resolveSessionLabel(ctx.sessionManager),
					parentSessionId: ctx.sessionManager.getSessionId(),
					skills: behavior.skills === false ? [] : behavior.skills,
					structuredOutput: structuredRuntime,
					acceptance: seqStep.acceptance,
					acceptanceContext: { mode: "chain" },
					onUpdate: (p) => {
							updateForegroundChild(foregroundControl, id, { status: "running" }, p.details?.progress?.[0]);
							const stepResults = p.details?.results || [];
							const stepProgress = p.details?.progress || [];
							if (foregroundControl && stepProgress.length > 0) {
								const current = stepProgress[0];
								foregroundControl.currentAgent = seqStep.agent;
								foregroundControl.currentIndex = globalTaskIndex;
								foregroundControl.currentActivityState = current?.activityState;
								foregroundControl.lastActivityAt = current?.lastActivityAt;
								foregroundControl.currentTool = current?.currentTool;
								foregroundControl.currentToolStartedAt = current?.currentToolStartedAt;
								foregroundControl.currentPath = current?.currentPath;
								foregroundControl.turnCount = current?.turnCount;
								foregroundControl.tokens = current?.tokens;
								foregroundControl.toolCount = current?.toolCount;
								foregroundControl.updatedAt = Date.now();
							}
							onUpdate?.({
								...p,
								details: {
									mode: "chain",
									results: results.concat(stepResults),
									progress: allProgress.concat(stepProgress),
									controlEvents: p.details?.controlEvents,
									chainAgents,
									totalSteps,
									currentStepIndex: stepIndex,
									outputs,
									workflowGraph: buildWorkflowGraphSnapshot({
										runId,
										mode: "chain",
										steps: chainSteps,
										results: results.concat(stepResults),
										currentStepIndex: stepIndex,
										currentFlatIndex: globalTaskIndex,
										dynamicChildren,
										dynamicGroupStatuses,
									}),
								},
							});
						},
				}).then((result) => {
					updateForegroundChild(foregroundControl, id, { status: result.interrupted ? "interrupted" : result.exitCode === 0 ? "completed" : "failed", sessionFile: result.sessionFile, error: result.error });
					return result;
				}, (error) => {
					updateForegroundChild(foregroundControl, id, { status: "failed" });
					throw error;
				}).finally(() => {
					unregister();
				});
				recordRun(seqStep.agent, cleanTask, r.exitCode, r.progressSummary?.durationMs ?? 0);

				globalTaskIndex++;
				results.push(r);
				logTaskOutput(stepIndex, 0, r, seqStep.as, seqStep.label);
				if (r.progress) allProgress.push(r.progress);
				if (r.artifactPaths) allArtifactPaths.push(r.artifactPaths);

				if (r.interrupted) {
					return {
						content: [{ type: "text", text: `Chain paused after interrupt at step ${stepIndex + 1} (${r.agent}). Waiting for explicit next action.` + formatInterruptedCleanup(results) }],
						details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex - 1 })),
					};
				}

				if (r.exitCode !== 0) {
					const summary = buildChainSummary(chainSteps, results, chainDir, "failed", {
						index: stepIndex,
						error: r.error || "Chain failed",
					}, failureSummaryOptions());
					return {
						content: [{ type: "text", text: summary }],
						details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex, currentFlatIndex: globalTaskIndex - 1 })),
						isError: true,
					};
				}

				if (behavior.output) {
					try {
						const expectedPath = path.isAbsolute(behavior.output)
							? behavior.output
							: path.join(chainDir, behavior.output);
						if (!fs.existsSync(expectedPath)) {
							const dirFiles = fs.readdirSync(chainDir);
							const mdFiles = dirFiles.filter((file) => file.endsWith(".md") && file !== "progress.md");
							const warning = mdFiles.length > 0
								? `Agent wrote to different file(s): ${mdFiles.join(", ")} instead of ${behavior.output}`
								: `Agent did not create expected output file: ${behavior.output}`;
							r.error = r.error ? `${r.error}\n${warning}` : warning;
						}
					} catch {
						// Ignore validation errors; this diagnostic should not mask successful chain output.
					}
				}

				if (seqStep.as) outputs[seqStep.as] = outputEntryFromResult(r, stepIndex);
				prev = getSingleResultOutput(r);
				if (seqStep.stopOn) {
					const matches = evaluateStopCondition(seqStep.stopOn, stepIndex, [{ agent: r.agent, as: seqStep.as, label: seqStep.label, exitCode: r.exitCode, structuredOutput: r.structuredOutput }], { sequential: true });
					if (matches.length > 0) stopRecord = buildStopRecord(seqStep.stopOn, stepIndex, matches);
				}
				if (stopRecord) {
					return {
						content: [{ type: "text", text: buildChainSummary(chainSteps, results, chainDir, "stopped", undefined, summaryOptions()) }],
						details: buildChainExecutionDetails(makeDetailsInput({ currentStepIndex: stepIndex })),
					};
				}
			}
		}

		const summary = buildChainSummary(chainSteps, results, chainDir, "completed", undefined, summaryOptions());

		return {
			content: [{ type: "text", text: summary }],
			details: buildChainExecutionDetails(makeDetailsInput()),
		};
	} finally {
		removeTrees(trees.created);
	}
}
