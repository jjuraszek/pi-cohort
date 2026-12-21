/**
 * Core execution logic for running subagents
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig } from "../../agents/agents.ts";
import { selectConfiguredExecutionBackend } from "../../execution-backend/configured-selection.ts";
import type { ConfiguredSelectionInput } from "../../execution-backend/configured-selection.ts";
import type { ExecutionBackendSelectionResult } from "../../execution-backend/selection.ts";
import {
	ensureArtifactsDir,
	getArtifactPaths,
	writeArtifact,
	writeMetadata,
} from "../../shared/artifacts.ts";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import {
	type ArtifactPaths,
	type ControlEvent,
	type ModelAttempt,
	type RunSyncOptions,
	type SingleResult,
	type Usage,
	DEFAULT_MAX_OUTPUT,
	truncateOutput,
	getSubagentDepthEnv,
} from "../../shared/types.ts";
import {
	applyChildEventToLifecycle,
	DEFAULT_CONTROL_CONFIG,
	buildControlEvent,
	deriveActivityState,
	shouldSilenceKill,
} from "../shared/subagent-control.ts";
import {
	getFinalOutput,
	findLatestSessionFile,
	extractTextFromContent,
} from "../../shared/utils.ts";
import { buildSkillInjection, resolveSkillsWithFallback } from "../../agents/skills.ts";
import { appendRecentOutput } from "../shared/recent-output.ts";
import { OpenToolCalls } from "../shared/open-tool-calls.ts";
import { blockedLine } from "../shared/completion-guard.ts";
import { formatPiRuntimeTarget, getPiSpawnCommand, PiRuntimeLaunchError } from "../shared/pi-spawn.ts";
import { pinChildAgentDir } from "../../shared/agent-dir.ts";
import { createJsonlWriter } from "../../shared/jsonl-writer.ts";
import { recordStop, stoppingAncestor, sweepBackgroundDescendants } from "../shared/stop-control.ts";
import { attachPostExitStdioGuard, trySignalChild } from "../../shared/post-exit-stdio-guard.ts";
import { buildPiArgs, cleanupTempDir } from "../shared/pi-args.ts";
import { mergeChildSettings } from "../shared/child-settings.ts";
import { captureSingleOutputSnapshot, formatFileOnlyFailure, validateFileOnlyOutputMode } from "../shared/single-output.ts";
import {
	buildModelCandidates,
	dropUncredentialedModels,
	formatModelAttemptNote,
	isRetryableModelFailure,
} from "../shared/model-fallback.ts";
import {
	createMutatingFailureState,
	didMutatingToolFail,
	isMutatingTool,
	nextLongRunningTrigger,
	recordMutatingFailure,
	resetMutatingFailureState,
	shouldEscalateMutatingFailures,
	summarizeRecentMutatingFailures,
} from "../shared/long-running-guard.ts";
import { acceptanceFailureMessage, evaluateAcceptance, formatAcceptancePrompt, resolveEffectiveAcceptance, stripAcceptanceReport } from "../shared/acceptance.ts";
import {
	acceptanceOutputByResult,
	artifactOutputByResult,
	emptyUsage,
	finalizeSingleAttempt,
	initializeAttempt,
	INTERRUPTED_FINAL_OUTPUT,
	snapshotProgress,
	snapshotResult,
	type AttemptSharedInit,
} from "./attempt-finalization.ts";
import {
	createExternalExecution,
	externalExecutionDiagnosticCode,
	ExternalStartDeadlineError,
	ExternalSurfaceLostError,
	isInterruptedExternalAttemptError,
	type ExternalExecution,
	type ExternalExecutionOptions,
} from "../shared/external-execution.ts";
import {
	runExternalSingleAttempt,
	type RunExternalSingleAttemptInput,
} from "./external-single-attempt.ts";

export { acceptanceOutputByResult, artifactOutputByResult };

export interface RunSyncDependencies {
	monotonicNow?: () => number;
	selectBackend?: (input: ConfiguredSelectionInput) => Promise<ExecutionBackendSelectionResult>;
	createExternalOwner?: (options: ExternalExecutionOptions) => Promise<ExternalExecution>;
	runNativeAttempt?: typeof runSingleAttempt;
	runExternalAttempt?: (input: RunExternalSingleAttemptInput) => Promise<SingleResult>;
}

function safeExternalFailure(phase: "startup" | "attempt" | "finish" | "cleanup", error?: unknown): string {
	const code = externalExecutionDiagnosticCode(error);
	return `External execution ${phase} failed${code ? ` (${code})` : ""}`;
}

function sumUsage(target: Usage, source: Usage): void {
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.cost += source.cost;
	target.turns += source.turns;
}

function stripAcceptanceReportsFromMessages(messages: Message[] | undefined): void {
	for (const message of messages ?? []) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part.type === "text" && "text" in part && typeof part.text === "string") {
				part.text = stripAcceptanceReport(part.text);
			}
		}
	}
}

async function runSingleAttempt(
	runtimeCwd: string,
	agent: AgentConfig,
	task: string,
	model: string | undefined,
	options: RunSyncOptions,
	shared: AttemptSharedInit,
	callerSignal?: AbortSignal,
): Promise<SingleResult> {
	const { args, env: sharedEnv, tempDir } = buildPiArgs({
		baseArgs: ["--mode", "json", "-p"],
		task,
		sessionEnabled: shared.sessionEnabled,
		sessionDir: options.sessionDir,
		sessionFile: options.sessionFile,
		model,
		thinking: agent.thinking,
		systemPromptMode: agent.systemPromptMode,
		inheritProjectContext: agent.inheritProjectContext,
		inheritSkills: agent.inheritSkills,
		tools: agent.tools,
		extensions: agent.extensions,
		settings: agent.settings,
		systemPrompt: shared.systemPrompt,
		cwd: options.cwd ?? runtimeCwd,
		promptFileStem: agent.name,
		runId: options.runId,
		childId: options.id,
		childAgentName: agent.name,
		childIndex: options.index ?? 0,
		parentSessionLabel: options.parentSessionLabel,
		parentSessionId: options.parentSessionId,
		parentEventSink: options.nestedRoute?.eventSink,
		parentControlInbox: options.nestedRoute?.controlInbox,
		parentRootRunId: options.nestedRoute?.rootRunId,
		parentCapabilityToken: options.nestedRoute?.capabilityToken,
		structuredOutput: options.structuredOutput,
		forwardedFlags: options.forwardedFlags,
		projectTrust: options.projectTrust,
	});

	const init = initializeAttempt(agent, task, model, options, shared);
	const { result, progress, startTime, allControlEvents, emitControlEvent } = init;
	let interruptedByControl = false;
	let pendingControlEvents: ControlEvent[] = init.pendingControlEvents;
	const controlConfig = init.controlConfig;
	const spawnEnv = { ...process.env, ...sharedEnv, ...getSubagentDepthEnv(options.maxSubagentDepth) };
	pinChildAgentDir(spawnEnv);
	let observedMutationAttempt = false;

	const exitCode = await new Promise<number>((resolve, reject) => {
		const spawnSpec = getPiSpawnCommand(args, options.runtime);
		const proc = spawn(spawnSpec.command, spawnSpec.args, {
			cwd: options.cwd ?? runtimeCwd,
			env: spawnEnv,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const jsonlWriter = createJsonlWriter(shared.jsonlPath, proc.stdout);
		let buf = "";
		let processClosed = false;
		let settled = false;
		let assistantError: string | undefined;
		let removeAbortListener: (() => void) | undefined;
		let removeInterruptListener: (() => void) | undefined;
		let activityTimer: NodeJS.Timeout | undefined;
		const openCalls = new OpenToolCalls();
		let partialUpdatePending = false;
		const publishCall = () => { progress.inFlightOutput = openCalls.publish(progress)?.output; };


		// Structured continuations can outlive a prose stop; drain only after settlement.
		const FINAL_STOP_GRACE_MS = 1000;
		const HARD_KILL_MS = 3000;
		let childExited = false;
		let forcedTerminationSignal = false;
		let cleanTerminalAssistantStopReceived = false;
		let structuredSettlementPending = Boolean(options.structuredOutput);
		let cleanStructuredSettlementReceived = false;
		let silenceHardKillTimer: NodeJS.Timeout | undefined;
		const cleanCompletionReceived = () => options.structuredOutput
			? cleanStructuredSettlementReceived && !options.signal?.aborted && !interruptedByControl && !silenceKillRequested
			: cleanTerminalAssistantStopReceived;
		let finalDrainTimer: NodeJS.Timeout | undefined;
		let finalHardKillTimer: NodeJS.Timeout | undefined;
		const clearFinalDrainTimers = () => {
			if (finalDrainTimer) {
				clearTimeout(finalDrainTimer);
				finalDrainTimer = undefined;
			}
			if (finalHardKillTimer) {
				clearTimeout(finalHardKillTimer);
				finalHardKillTimer = undefined;
			}
		};
		const startFinalDrain = () => {
			if (childExited || finalDrainTimer || settled || processClosed) return;
			finalDrainTimer = setTimeout(() => {
				if (settled || processClosed) return;
				const termSent = trySignalChild(proc, "SIGTERM");
				if (!termSent) return;
				forcedTerminationSignal = true;
				if (!cleanCompletionReceived() && !assistantError) {
					result.error = result.error ?? `Subagent process did not exit within ${FINAL_STOP_GRACE_MS}ms after its final message. Forcing termination.`;
				}
				finalHardKillTimer = setTimeout(() => {
					if (settled || processClosed) return;
					forcedTerminationSignal = trySignalChild(proc, "SIGKILL") || forcedTerminationSignal;
				}, HARD_KILL_MS);
				finalHardKillTimer.unref?.();
			}, FINAL_STOP_GRACE_MS);
			finalDrainTimer.unref?.();
		};

		let silenceKillRequested = false;
		const requestSilenceKill = (silenceMs: number) => {
			if (silenceKillRequested || childExited || settled || processClosed) return;
			silenceKillRequested = true;
			const closedAdmission = closeChildAdmission(options);
			const termSent = trySignalChild(proc, "SIGTERM");
			if (termSent) {
				result.error ??= `Subagent killed: in-flight turn produced no output for ${Math.round(silenceMs / 1000)}s ` +
					`(exceeded inFlightSilenceKillMs=${controlConfig.inFlightSilenceKillMs}ms). Likely wedged in a tool call.`;
			}
			try {
				if (closedAdmission) sweepBackgroundDescendants(options.nestedRoute, options.id!);
			} catch (error) {
				result.error = [result.error, error instanceof Error ? error.message : String(error)].filter(Boolean).join("\n");
			}
			if (!termSent) return;
			forcedTerminationSignal = true;
			silenceHardKillTimer = setTimeout(() => {
				if (settled || processClosed) return;
				forcedTerminationSignal = trySignalChild(proc, "SIGKILL") || forcedTerminationSignal;
			}, HARD_KILL_MS);
			silenceHardKillTimer.unref?.();
		};


		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			structuredSettlementPending = false;
			if (silenceHardKillTimer) clearTimeout(silenceHardKillTimer);
			clearFinalDrainTimers();
			clearStdioGuard();
			if (activityTimer) {
				clearInterval(activityTimer);
				activityTimer = undefined;
			}
			removeAbortListener?.();
			removeInterruptListener?.();
			resolve(code);
		};

		const drainPendingControlEvents = (): ControlEvent[] | undefined => {
			if (pendingControlEvents.length === 0) return undefined;
			const events = pendingControlEvents;
			pendingControlEvents = [];
			return events;
		};

		let activeLongRunningNotified = false;
		let pendingToolResult: { tool: string; path?: string; mutates: boolean; startedAt?: number } | undefined;
		const mutatingFailures = createMutatingFailureState();
		const mutatingFailureWindowMs = 5 * 60_000;
		const currentToolDurationMs = (now: number) => progress.currentToolStartedAt ? Math.max(0, now - progress.currentToolStartedAt) : undefined;
		const emitNeedsAttention = (now: number, input: { message?: string; reason?: ControlEvent["reason"]; recentFailureSummary?: string; currentTool?: string; currentPath?: string; currentToolDurationMs?: number } = {}): boolean => {
			if (!controlConfig.enabled) return false;
			const previous = progress.activityState;
			progress.activityState = "needs_attention";
			const event = buildControlEvent({
				type: "needs_attention",
				from: previous,
				to: "needs_attention",
				runId: options.runId,
				agent: agent.name,
				index: options.index,
				ts: now,
				lastActivityAt: progress.lastActivityAt,
				message: input.message,
				reason: input.reason ?? "idle",
				turns: result.usage.turns,
				tokens: progress.tokens,
				toolCount: progress.toolCount,
				currentTool: input.currentTool ?? progress.currentTool,
				currentToolDurationMs: input.currentToolDurationMs ?? currentToolDurationMs(now),
				currentPath: input.currentPath ?? progress.currentPath,
				recentFailureSummary: input.recentFailureSummary,
			});
			emitControlEvent(event);
			return previous !== "needs_attention";
		};
		const emitActiveLongRunning = (now: number, reason: ControlEvent["reason"]): boolean => {
			if (!controlConfig.enabled || activeLongRunningNotified || progress.activityState === "needs_attention") return false;
			activeLongRunningNotified = true;
			const previous = progress.activityState;
			progress.activityState = "active_long_running";
			emitControlEvent(buildControlEvent({
				type: "active_long_running",
				from: previous,
				to: "active_long_running",
				runId: options.runId,
				agent: agent.name,
				index: options.index,
				ts: now,
				message: `${agent.name} is still active but long-running`,
				reason,
				turns: result.usage.turns,
				tokens: progress.tokens,
				toolCount: progress.toolCount,
				currentTool: progress.currentTool,
				currentToolDurationMs: currentToolDurationMs(now),
				currentPath: progress.currentPath,
				elapsedMs: now - startTime,
			}));
			return true;
		};
		const updateActivityState = (now: number): boolean => {
			if (structuredSettlementPending
				&& now - (progress.lastProductiveSignalAt ?? startTime) >= controlConfig.inFlightSilenceCeilingMs) {
				result.error ??= "Subagent awaiting structured settlement exceeded its silence ceiling. Forcing termination.";
				startFinalDrain();
			}
			if (!controlConfig.enabled && structuredSettlementPending && shouldSilenceKill({
				turnOpen: progress.turnOpen || structuredSettlementPending,
				lastProductiveSignalAt: progress.lastProductiveSignalAt,
				startedAt: startTime,
				now,
				killMs: controlConfig.inFlightSilenceKillMs,
			})) {
				requestSilenceKill(now - (progress.lastProductiveSignalAt ?? startTime));
			}
			if (!controlConfig.enabled) return false;
			const idleState = deriveActivityState({
				config: controlConfig,
				startedAt: startTime,
				lastActivityAt: progress.lastActivityAt,
				now,
				inFlightTurn: progress.turnOpen || structuredSettlementPending,
				lastProductiveSignalAt: progress.lastProductiveSignalAt,
			});
			if (idleState === "needs_attention") {
				const notified = progress.activityState === "needs_attention" ? false : emitNeedsAttention(now);
				if (shouldSilenceKill({
					turnOpen: progress.turnOpen || structuredSettlementPending,
					lastProductiveSignalAt: progress.lastProductiveSignalAt,
					startedAt: startTime,
					now,
					killMs: controlConfig.inFlightSilenceKillMs,
				})) {
					requestSilenceKill(now - (progress.lastProductiveSignalAt ?? startTime));
				}
				return notified;
			}
			const activeReason = nextLongRunningTrigger(controlConfig, {
				startedAt: startTime,
				now,
				turns: result.usage.turns,
				tokens: progress.tokens,
			});
			return activeReason ? emitActiveLongRunning(now, activeReason) : false;
		};


		const emitUpdateSnapshot = (text: string) => {
			if (!options.onUpdate || processClosed) return;
			const progressSnapshot = snapshotProgress(progress);
			const resultSnapshot = snapshotResult(result, progressSnapshot);
			const controlEvents = drainPendingControlEvents();
			options.onUpdate({
				content: [{ type: "text", text }],
				details: {
					mode: "single",
					results: [resultSnapshot],
					progress: [progressSnapshot],
					controlEvents,
				},
			});
		};

		const fireUpdate = () => {
			if (!options.onUpdate || processClosed) return;
			partialUpdatePending = false;
			progress.durationMs = Date.now() - startTime;
			emitUpdateSnapshot(getFinalOutput(result.messages) || "(running...)");
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			jsonlWriter.writeLine(line);
			let evt: { type?: string; message?: Message; toolName?: string; toolCallId?: string; partialResult?: { content?: unknown }; args?: unknown; aborted?: boolean };
			try {
				evt = JSON.parse(line) as typeof evt;
			} catch {
				// Non-JSON stdout lines are expected; only structured events are parsed.
				return;
			}

			const now = Date.now();
			progress.durationMs = now - startTime;
			progress.lastActivityAt = now;
			const lifecycle = applyChildEventToLifecycle(
				{ turnOpen: progress.turnOpen, lastProductiveSignalAt: progress.lastProductiveSignalAt },
				{
					type: evt.type,
					hasToolCall: evt.type === "message_end" && Array.isArray(evt.message?.content)
						&& evt.message.content.some((part) => (part as { type?: string }).type === "toolCall"),
				},
				now,
			);
			progress.turnOpen = lifecycle.turnOpen;
			progress.lastProductiveSignalAt = lifecycle.lastProductiveSignalAt;
			updateActivityState(now);

			if (options.structuredOutput && evt.type === "agent_settled") {
				structuredSettlementPending = false;
				cleanStructuredSettlementReceived = !evt.aborted && !assistantError
					&& !options.signal?.aborted && !interruptedByControl && !silenceKillRequested;
				if (evt.aborted) result.error ??= "Subagent settlement aborted.";
				startFinalDrain();
			}

			if (evt.type === "tool_execution_start") {
				const toolArgs = evt.args && typeof evt.args === "object" && !Array.isArray(evt.args)
					? evt.args as Record<string, unknown>
					: {};
				progress.toolCount++;
				const call = openCalls.start(evt.toolCallId, evt.toolName ?? "tool", toolArgs, now);
				publishCall();
				const mutates = isMutatingTool(evt.toolName, toolArgs);
				observedMutationAttempt = observedMutationAttempt || mutates;
				pendingToolResult = { tool: call.name, path: call.path, mutates, startedAt: now };
				fireUpdate();
			}

			if (evt.type === "tool_execution_update") {
				openCalls.update(evt.toolCallId, evt.partialResult);
				publishCall();
				partialUpdatePending = true;
			}

			if (evt.type === "tool_execution_end") {
				const ended = openCalls.end(evt.toolCallId);
				if (ended) progress.recentTools.push({ tool: ended.name, args: ended.args, endMs: now });
				publishCall();
				fireUpdate();
			}

			if (evt.type === "message_end" && evt.message) {
				result.messages.push(evt.message);
				if (evt.message.role === "assistant") {
					result.usage.turns++;
					progress.turnCount = result.usage.turns;
					const u = evt.message.usage;
					if (u) {
						result.usage.input += u.input || 0;
						result.usage.output += u.output || 0;
						result.usage.cacheRead += u.cacheRead || 0;
						result.usage.cacheWrite += u.cacheWrite || 0;
						result.usage.cost += u.cost?.total || 0;
						progress.tokens = result.usage.input + result.usage.output;
					}
					if (!result.model && evt.message.model) result.model = evt.message.model;
					if (evt.message.errorMessage) assistantError = evt.message.errorMessage;
					const assistantText = extractTextFromContent(evt.message.content);
					appendRecentOutput(progress, assistantText);
					// Unstructured runs still drain on the final assistant message.
					const stopReason = (evt.message as { stopReason?: string }).stopReason;
					const hasToolCall = Array.isArray(evt.message.content)
						&& evt.message.content.some((part) => (part as { type?: string }).type === "toolCall");
					if (stopReason === "stop" && !hasToolCall) {
						if (!evt.message.errorMessage && assistantText.trim()) assistantError = undefined;
						cleanTerminalAssistantStopReceived ||= !evt.message.errorMessage;
						if (!options.structuredOutput) startFinalDrain();
					}
				} else if (evt.message.role === "toolResult") {
					appendRecentOutput(progress, extractTextFromContent(evt.message.content));
				}
				updateActivityState(now);
				fireUpdate();
			}

			if (evt.type === "tool_result_end" && evt.message) {
				result.messages.push(evt.message);
				const resultText = extractTextFromContent(evt.message.content);
				appendRecentOutput(progress, resultText);
				const toolSnapshot = pendingToolResult;
				pendingToolResult = undefined;
				if (toolSnapshot?.mutates && didMutatingToolFail(resultText)) {
					recordMutatingFailure(mutatingFailures, {
						tool: toolSnapshot.tool,
						path: toolSnapshot.path,
						error: resultText.split("\n").find((line) => line.trim())?.trim().slice(0, 180) ?? "mutating tool failed",
						ts: now,
					}, mutatingFailureWindowMs);
					if (shouldEscalateMutatingFailures(mutatingFailures, controlConfig.failedToolAttemptsBeforeAttention)) {
						emitNeedsAttention(now, {
							message: `${agent.name} needs attention after repeated mutating tool failures`,
							reason: "tool_failures",
							currentTool: toolSnapshot.tool,
							currentPath: toolSnapshot.path,
							currentToolDurationMs: toolSnapshot.startedAt ? Math.max(0, now - toolSnapshot.startedAt) : undefined,
							recentFailureSummary: summarizeRecentMutatingFailures(mutatingFailures),
						});
					}
				} else if (toolSnapshot?.mutates) {
					resetMutatingFailureState(mutatingFailures);
				}
				fireUpdate();
			}
		};

		if (options.onUpdate || controlConfig.enabled || options.structuredOutput) {
			activityTimer = setInterval(() => {
				if (processClosed || settled) return;
				const now = Date.now();
				if (updateActivityState(now) || partialUpdatePending) {
					progress.durationMs = now - startTime;
					fireUpdate();
				}
			}, 1000);
			activityTimer.unref?.();
		}

		let stderrBuf = "";

		const clearStdioGuard = attachPostExitStdioGuard(proc, { idleMs: 2000, hardMs: 8000 });
		const refreshStructuredWait = () => {
			if (!structuredSettlementPending) return;
			progress.lastActivityAt = Date.now();
			progress.lastProductiveSignalAt = progress.lastActivityAt;
		};
		proc.stdout.on("data", (d) => {
			refreshStructuredWait();
			buf += d.toString();
			const lines = buf.split("\n");
			buf = lines.pop() || "";
			lines.forEach(processLine);
		});
		proc.stderr.on("data", (d) => {
			refreshStructuredWait();
			stderrBuf += d.toString();
		});
		proc.on("exit", () => {
			childExited = true;
			clearFinalDrainTimers();
		});
		proc.on("close", (code, signal) => {
			clearFinalDrainTimers();
			clearStdioGuard();
			void jsonlWriter.close().catch(() => {
				// JSONL artifact flush is best effort.
			});
			cleanupTempDir(tempDir);
			processClosed = true;
			if (buf.trim()) processLine(buf);
			if (!result.error && assistantError) result.error = assistantError;
			const forcedDrainAfterFinalSuccess = forcedTerminationSignal && cleanCompletionReceived() && !result.error;
			if (code !== 0 && stderrBuf.trim() && !result.error && !forcedDrainAfterFinalSuccess) {
				result.error = stderrBuf.trim();
			}
			const finalCode = forcedDrainAfterFinalSuccess ? 0 : forcedTerminationSignal || signal ? (code ?? 1) : (code ?? 0);
			finish(finalCode);
		});
		proc.on("error", (error) => {
			clearFinalDrainTimers();
			clearStdioGuard();
			void jsonlWriter.close().catch(() => {
				// JSONL artifact flush is best effort.
			});
			cleanupTempDir(tempDir);
			if (!result.error) {
				result.error = error instanceof Error ? error.message : String(error);
			}
			reject(new PiRuntimeLaunchError(`${formatPiRuntimeTarget(options.runtime)}: ${error.message}`));
			finish(1);
		});

		// A fallback replaces the previous attempt's final snapshot before its first event.
		if (shared.attemptNotes.length > 0) fireUpdate();

		if (options.signal) {
			const kill = () => {
				if (processClosed) return;
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!childExited) trySignalChild(proc, "SIGKILL");
				}, 3000).unref?.();
			};
			if (options.signal.aborted) kill();
			else {
				options.signal.addEventListener("abort", kill, { once: true });
				removeAbortListener = () => options.signal?.removeEventListener("abort", kill);
			}
		}

		if (options.interruptSignal) {
			const interrupt = () => {
				if (processClosed || settled) return;
				if (options.signal?.aborted || callerSignal?.aborted) {
					result.interrupted = true;
					return;
				}
				interruptedByControl = true;
				progress.status = "running";
				progress.durationMs = Date.now() - startTime;
				result.interrupted = true;
				result.finalOutput = INTERRUPTED_FINAL_OUTPUT;
				progress.activityState = undefined;
				fireUpdate();
				trySignalChild(proc, "SIGINT");
				setTimeout(() => {
					if (settled || processClosed) return;
					trySignalChild(proc, "SIGTERM");
				}, 1000).unref?.();
				setTimeout(() => {
					if (!processClosed) trySignalChild(proc, "SIGKILL");
				}, 3000).unref?.();
			};
			if (options.interruptSignal.aborted) interrupt();
			else {
				options.interruptSignal.addEventListener("abort", interrupt, { once: true });
				removeInterruptListener = () => options.interruptSignal?.removeEventListener("abort", interrupt);
			}
		}
	}).finally(() => cleanupTempDir(tempDir));
	result.exitCode = exitCode;
	return finalizeSingleAttempt(result, progress, {
		agent,
		options,
		outputSnapshot: shared.outputSnapshot,
		observedMutationAttempt,
		interruptedByControl,
		allControlEvents,
		emitControlEvent,
		startTime,
	});
}

function closeChildAdmission(options: RunSyncOptions): boolean {
	if (!options.id || stoppingAncestor(options.nestedRoute, options.runId, options.id)) return false;
	return recordStop(options.nestedRoute, options.id);
}

function refusedLaunch(agent: string, task: string, options: RunSyncOptions): SingleResult | undefined {
	const stopped = stoppingAncestor(options.nestedRoute, options.runId, options.id);
	if (!stopped && !options.signal?.aborted && !options.interruptSignal?.aborted) return undefined;
	return {
		id: options.id, label: options.label, agent, task, exitCode: 0, messages: [], usage: emptyUsage(), interrupted: true,
		finalOutput: stopped ? `Subagent launch refused: ${stopped.slice(0, 6)} is stopping.` : "Interrupted before launch.",
	};
}

export async function runSync(
	...args: Parameters<typeof runOwnedSync>
): Promise<SingleResult> {
	const options = args[4];
	const refused = refusedLaunch(args[2], args[3], options);
	if (refused) return refused;
	let closedAdmission = false;
	const stop = () => { closedAdmission = closeChildAdmission(options) || closedAdmission; };
	options.signal?.addEventListener("abort", stop, { once: true });
	options.interruptSignal?.addEventListener("abort", stop, { once: true });
	try {
		return await runOwnedSync(...args);
	} finally {
		options.signal?.removeEventListener("abort", stop);
		options.interruptSignal?.removeEventListener("abort", stop);
		if (closedAdmission) sweepBackgroundDescendants(options.nestedRoute, options.id!);
	}
}

async function runOwnedSync(
	runtimeCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	options: RunSyncOptions,
	dependencies: RunSyncDependencies = {},
): Promise<SingleResult> {
	const failedResult = (agent: string, task: string, error: string): SingleResult => ({
		id: options.id, label: options.label, agent, task, exitCode: 1, messages: [], usage: emptyUsage(), error,
	});
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) return failedResult(agentName, task, `Unknown agent: ${agentName}`);
	const monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
	const startedAt = monotonicNow();
	const maxRuntimeMs = options.controlConfig?.maxRuntimeMs ?? DEFAULT_CONTROL_CONFIG.maxRuntimeMs;
	const controller = new AbortController();
	const callerSignal = options.signal;
	const forwardAbort = () => controller.abort();
	if (callerSignal?.aborted) forwardAbort();
	else callerSignal?.addEventListener("abort", forwardAbort, { once: true });
	options = { ...options, signal: controller.signal };
	let capElapsedMs: number | undefined;
	let capStopError: string | undefined;
	let capTimer: NodeJS.Timeout | undefined;
	let resolveCap!: () => void;
	const capReached = new Promise<void>((resolve) => { resolveCap = resolve; });
	const capError = () => [
		`Subagent killed: ran for ${Math.round(capElapsedMs! / 1000)}s (exceeded maxRuntimeMs=${maxRuntimeMs}ms).`,
		capStopError,
	].filter(Boolean).join("\n");
	const rewriteCappedResult = (result: SingleResult): boolean => {
		if (capElapsedMs === undefined || (result.exitCode === 0 && !result.error && !result.interrupted)) return false;
		result.exitCode = 1;
		result.interrupted = undefined;
		result.error = result.error ? `${capError()}\n${result.error}` : capError();
		if (result.finalOutput === INTERRUPTED_FINAL_OUTPUT) result.finalOutput = undefined;
		if (result.progress) {
			result.progress.status = "failed";
			result.progress.error = result.error;
		}
		return true;
	};
	const armCap = () => {
		capTimer = setTimeout(() => {
			if (options.signal?.aborted || options.interruptSignal?.aborted) return;
			const elapsedMs = monotonicNow() - startedAt;
			if (elapsedMs < maxRuntimeMs) {
				armCap();
				return;
			}
			capElapsedMs = elapsedMs;
			resolveCap();
			const closedAdmission = closeChildAdmission(options);
			controller.abort();
			try {
				if (closedAdmission) sweepBackgroundDescendants(options.nestedRoute, options.id!);
			} catch (error) {
				capStopError = error instanceof Error ? error.message : String(error);
			}
		}, Math.min(Math.max(0, maxRuntimeMs - (monotonicNow() - startedAt)), 2_147_483_647));
		capTimer.unref?.();
	};
	armCap();
	try {
		const outputModeValidationError = validateFileOnlyOutputMode(options.outputMode, options.outputPath, `Single run (${agentName})`);
		if (outputModeValidationError) {
			return { ...failedResult(agentName, task, outputModeValidationError), outputMode: options.outputMode };
		}

		try {
			getPiSpawnCommand([], options.runtime);
		} catch (error) {
			return failedResult(agentName, task, error instanceof Error ? error.message : String(error));
		}

		const childCwd = options.cwd ?? runtimeCwd;
		options.onBackend?.("undecided");
		let backendSelection: ExecutionBackendSelectionResult;
		try {
			const selection = await Promise.race([
				(dependencies.selectBackend ?? selectConfiguredExecutionBackend)({
					cwd: childCwd,
					userConfig: { executionBackend: options.executionBackend },
				}),
				capReached.then(() => undefined),
			]);
			if (capElapsedMs !== undefined) return failedResult(agentName, task, capError());
			backendSelection = selection!;
			options.onBackend?.(backendSelection.selection.kind);
		} catch (error) {
			if (capElapsedMs !== undefined) return failedResult(agentName, task, capError());
			return failedResult(agentName, task, error instanceof Error ? error.message : String(error));
		}

		const shareEnabled = options.share === true;
		const effectiveAcceptance = resolveEffectiveAcceptance({
			explicit: options.acceptance,
			agentName,
			task,
			mode: options.acceptanceContext?.mode ?? "single",
			async: options.acceptanceContext?.async,
			dynamic: options.acceptanceContext?.dynamic,
			dynamicGroup: options.acceptanceContext?.dynamicGroup,
		});
		const acceptancePrompt = formatAcceptancePrompt(effectiveAcceptance, { structuredOutput: Boolean(options.structuredOutput) });
		const taskWithAcceptance = acceptancePrompt ? `${task}\n${acceptancePrompt}` : task;
		const sessionEnabled = Boolean(options.sessionFile || options.sessionDir) || shareEnabled;
		const skillNames = options.skills ?? agent.skills ?? [];
		const skillCwd = options.cwd ?? runtimeCwd;
		const { resolved: resolvedSkills, missing: missingSkills } = resolveSkillsWithFallback(skillNames, skillCwd, runtimeCwd);
		if (skillNames.some((skill) => skill.trim() === "pi-cohort") && missingSkills.includes("pi-cohort")) {
			return failedResult(agentName, task, "Skills not found: pi-cohort");
		}
		let systemPrompt = agent.systemPrompt?.trim() || "";
		if (resolvedSkills.length > 0) {
			const skillInjection = buildSkillInjection(resolvedSkills);
			systemPrompt = systemPrompt ? `${systemPrompt}\n\n${skillInjection}` : skillInjection;
		}

		const { candidates, error: credentialError } = dropUncredentialedModels(buildModelCandidates(
			options.modelOverride ?? agent.model ?? options.parentModel,
			agent.fallbackModels,
			options.availableModels,
			options.preferredModelProvider,
		), options.uncredentialedProviders, options.availableModels);
		if (credentialError) return failedResult(agentName, task, credentialError);
		const effectiveAgent: AgentConfig = {
			...agent,
			thinking: agent.thinking ?? options.parentThinking,
			settings: mergeChildSettings(agent.settings, options.settings),
		};
		const attemptedModels: string[] = [];
		const modelAttempts: ModelAttempt[] = [];
		const aggregateUsage = emptyUsage();
		const attemptNotes: string[] = [];
		let totalToolCount = 0;
		let totalDurationMs = 0;

		let artifactPathsResult: ArtifactPaths | undefined;
		let jsonlPath: string | undefined;
		if (options.artifactsDir && options.artifactConfig?.enabled !== false) {
			artifactPathsResult = getArtifactPaths(options.artifactsDir, options.runId, agentName, options.index);
			ensureArtifactsDir(options.artifactsDir);
			if (options.artifactConfig?.includeInput !== false) {
				writeArtifact(artifactPathsResult.inputPath, `# Task for ${agentName}\n\n${taskWithAcceptance}`);
			}
			if (options.artifactConfig?.includeJsonl !== false) {
				jsonlPath = artifactPathsResult.jsonlPath;
			}
		}

		let lastResult: SingleResult | undefined;
		let externalOwner: ExternalExecution | undefined;
		const childId = `child-${options.index ?? 0}`;
		const refused = refusedLaunch(agentName, task, options);
		if (refused) {
			rewriteCappedResult(refused);
			return refused;
		}
		if (backendSelection.selection.kind === "external") {
			try {
				externalOwner = await (dependencies.createExternalOwner ?? createExternalExecution)({
					backend: backendSelection.selection.backend,
					runtime: options.runtime,
					runId: options.runId,
					childId,
					cwd: childCwd,
					title: agentName,
					settings: effectiveAgent.settings,
					signal: options.signal!,
					startDeadlineMs: options.controlConfig?.startDeadlineMs,
				});
				await externalOwner.ready;
			} catch (error) {
				lastResult = failedResult(agentName, task, error instanceof PiRuntimeLaunchError || error instanceof ExternalSurfaceLostError ? error.message : safeExternalFailure("startup"));
				rewriteCappedResult(lastResult);
			}
		}

		const modelsToTry = candidates.length > 0 ? candidates : [undefined];
		if (!lastResult) for (let i = 0; i < modelsToTry.length; i++) {
			lastResult = refusedLaunch(agentName, task, options);
			if (lastResult) {
				rewriteCappedResult(lastResult);
				break;
			}
			const candidate = modelsToTry[i];
			if (candidate) attemptedModels.push(candidate);
			const outputSnapshot = captureSingleOutputSnapshot(options.outputPath);
			const shared = {
				sessionEnabled,
				systemPrompt,
				resolvedSkillNames: resolvedSkills.length > 0 ? resolvedSkills.map((skill) => skill.name) : undefined,
				skillsWarning: missingSkills.length > 0 ? `Skills not found: ${missingSkills.join(", ")}` : undefined,
				jsonlPath,
				artifactPaths: artifactPathsResult,
				attemptNotes,
				outputSnapshot,
				originalTask: task,
			};
			let result: SingleResult;
			let unretryable = false;
			if (externalOwner) {
				try {
					result = await (dependencies.runExternalAttempt ?? runExternalSingleAttempt)({
						owner: externalOwner,
						attemptId: `${childId}-attempt-${i}`,
						runtimeCwd,
						agent: effectiveAgent,
						model: candidate,
						task: taskWithAcceptance,
						options,
						shared,
					});
				} catch (error) {
					unretryable = error instanceof PiRuntimeLaunchError || error instanceof ExternalStartDeadlineError || error instanceof ExternalSurfaceLostError;
					if (isInterruptedExternalAttemptError(error)) {
						const code = externalExecutionDiagnosticCode(error);
						result = {
							...failedResult(agentName, task, `${error.message}${code ? ` (${code})` : ""}`),
							exitCode: 0,
							interrupted: true,
						};
					} else {
						result = failedResult(agentName, task, unretryable ? (error as Error).message : safeExternalFailure("attempt", error));
					}
				}
			} else {
				try {
					result = await (dependencies.runNativeAttempt ?? runSingleAttempt)(
						runtimeCwd, effectiveAgent, taskWithAcceptance, candidate, options, shared, callerSignal,
					);
				} catch (error) {
					if (!(error instanceof PiRuntimeLaunchError)) throw error;
					unretryable = true;
					result = failedResult(agentName, task, error.message);
				}
			}
			const capped = rewriteCappedResult(result);
			lastResult = result;
			sumUsage(aggregateUsage, result.usage);
			totalToolCount += result.progressSummary?.toolCount ?? 0;
			totalDurationMs += result.progressSummary?.durationMs ?? 0;
			const attemptSucceeded = result.exitCode === 0 && (result.interrupted || !result.error);
			const attempt: ModelAttempt = {
				model: candidate ?? result.model ?? agent.model ?? "default",
				success: attemptSucceeded,
				exitCode: result.exitCode,
				error: result.error,
				usage: { ...result.usage },
			};
			modelAttempts.push(attempt);
			if (capped || result.interrupted || attemptSucceeded) {
				break;
			}
			if (unretryable || blockedLine(result.error ?? "") || !isRetryableModelFailure(result.error) || i === modelsToTry.length - 1) {
				break;
			}
			attemptNotes.push(formatModelAttemptNote(attempt, modelsToTry[i + 1]));
		}

		const result = lastResult ?? failedResult(agentName, task, "Subagent did not produce a result.");

		let postLoopError: unknown;
		let externalMetadata: { metadataPath: string; payload: object } | undefined;
		let preservedAt: string | undefined;
		let notPreservedReason = "artifact output disabled";
		try {
			result.usage = aggregateUsage;
			result.attemptedModels = attemptedModels.length > 0 ? attemptedModels : undefined;
			result.modelAttempts = modelAttempts.length > 0 ? modelAttempts : undefined;
			result.progressSummary = {
				toolCount: totalToolCount,
				tokens: aggregateUsage.input + aggregateUsage.output,
				durationMs: totalDurationMs,
			};
			if (attemptNotes.length > 0 && result.progress) {
				result.progress.recentOutput = [...attemptNotes, ...result.progress.recentOutput];
				if (result.progress.recentOutput.length > 50) {
					result.progress.recentOutput.splice(50);
					result.progress.recentHistoryCut = true;
				}
			}

			if (artifactPathsResult && options.artifactConfig?.enabled !== false) {
				result.artifactPaths = artifactPathsResult;
				if (options.artifactConfig?.includeOutput !== false) {
					try {
						writeArtifact(artifactPathsResult.outputPath, artifactOutputByResult.get(result) ?? result.finalOutput ?? "");
						preservedAt = artifactPathsResult.outputPath;
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						notPreservedReason = `artifact write failed: ${message}`;
						throw error;
					}
				}
				if (options.artifactConfig?.includeMetadata !== false) {
					const { metadataPath } = artifactPathsResult;
					const payload = {
						runId: options.runId,
						agent: agentName,
						task,
						exitCode: result.exitCode,
						usage: result.usage,
						model: result.model,
						attemptedModels: result.attemptedModels,
						modelAttempts: result.modelAttempts,
						durationMs: result.progressSummary?.durationMs,
						toolCount: result.progressSummary?.toolCount,
						error: result.error,
						skills: result.skills,
						skillsWarning: result.skillsWarning,
						timestamp: Date.now(),
						...(externalOwner ? { executionSurface: { handle: externalOwner.surface } } : {}),
					};
					writeMetadata(metadataPath, payload);
					if (externalOwner) externalMetadata = { metadataPath, payload };
				}

				if (options.maxOutput) {
					const config = { ...DEFAULT_MAX_OUTPUT, ...options.maxOutput };
					const truncationResult = truncateOutput(result.finalOutput ?? "", config, artifactPathsResult.outputPath);
					if (truncationResult.truncated) result.truncation = truncationResult;
				}
			} else if (options.maxOutput) {
				const config = { ...DEFAULT_MAX_OUTPUT, ...options.maxOutput };
				const truncationResult = truncateOutput(result.finalOutput ?? "", config);
				if (truncationResult.truncated) result.truncation = truncationResult;
			}

			if (options.sessionFile && (existsSync(options.sessionFile) || result.messages?.length)) {
				result.sessionFile = options.sessionFile;
			} else if (shareEnabled && options.sessionDir) {
				const sessionFile = findLatestSessionFile(options.sessionDir);
				if (sessionFile) result.sessionFile = sessionFile;
			}

			result.acceptance = await evaluateAcceptance({
				acceptance: effectiveAcceptance,
				output: acceptanceOutputByResult.get(result) ?? result.finalOutput ?? "",
				cwd: options.cwd ?? runtimeCwd,
			});
			const acceptanceFailure = acceptanceFailureMessage(result.acceptance);
			stripAcceptanceReportsFromMessages(result.messages);
			if (acceptanceFailure && result.acceptance.explicit && result.exitCode === 0 && !result.interrupted) {
				result.exitCode = 1;
				result.error = result.error ? `${result.error}\n${acceptanceFailure}` : acceptanceFailure;
				if (result.progress) {
					result.progress.status = "failed";
					result.progress.error = result.error;
				}
			}
		} catch (error) {
			postLoopError = error;
		}

		if (externalOwner) {
			const recordExternalFailure = (phase: "finish" | "cleanup") => {
				const message = safeExternalFailure(phase);
				result.exitCode = 1;
				result.error = result.error ? `${result.error}\n${message}` : message;
			};
			const delivered = !postLoopError && result.exitCode === 0 && !result.error && !result.interrupted;
			try {
				result.executionSurface = await externalOwner.finish(delivered ? "delivered" : "retained");
			} catch {
				recordExternalFailure("finish");
				result.executionSurface = { handle: externalOwner.surface, retained: true };
			}
			if (postLoopError) recordExternalFailure("cleanup");
			if (externalMetadata) {
				try {
					writeAtomicJson(externalMetadata.metadataPath, {
						...externalMetadata.payload,
						executionSurface: result.executionSurface,
						exitCode: result.exitCode,
						error: result.error,
					});
				} catch {
					recordExternalFailure("cleanup");
				}
			}
		}

		if (options.outputMode === "file-only"
			&& (result.exitCode !== 0 || result.outputSaveError)
			&& !blockedLine(result.error ?? "")) {
			result.finalOutput = formatFileOnlyFailure({
				outputPath: options.outputPath,
				saveError: result.outputSaveError,
				...(preservedAt !== undefined ? { preservedAt } : { notPreservedReason }),
			});
			result.truncation = undefined;
		}
		if (!externalOwner && postLoopError) throw postLoopError;

		return result;
	} finally {
		if (capTimer) clearTimeout(capTimer);
		callerSignal?.removeEventListener("abort", forwardAbort);
	}
}
