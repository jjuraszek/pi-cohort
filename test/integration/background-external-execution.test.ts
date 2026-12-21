/**
 * Integration test for background external execution routing.
 *
 * Tests runExternalBackgroundAttempt through a registered fake backend,
 * exercising the real child host, control channel, session watcher, and
 * session file creation paths. Unix-only (child host is unsupported on win32).
 *
 * Coverage: single-leaf external attempt, success, failure, observation callback.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { after, test } from "node:test";
import { registerExecutionBackend } from "../../src/execution-backend/registry.ts";
import { createDetachedExecutionBackendCoordinator } from "../../src/execution-backend/reload.ts";
import type { ExecutionBackend, ExecutionSurfaceRequest } from "../../src/execution-backend/types.ts";
import { createExternalExecution as createExternalExecutionImpl } from "../../src/runs/shared/external-execution.ts";
import { runExternalBackgroundAttempt as runExternalBackgroundAttemptImpl, type OnSynthesizedChildEvent } from "../../src/runs/background/external-attempt.ts";
import { runSingleStep as runSingleStepImpl } from "../../src/runs/background/subagent-runner.ts";
import { DEFAULT_CONTROL_CONFIG } from "../../src/runs/shared/subagent-control.ts";
import { getArtifactPaths } from "../../src/shared/artifacts.ts";
import { PINNED_AGENT_DIR } from "../../src/shared/agent-dir.ts";
import { createMockPi, createTempDir, removeTempDir } from "../support/helpers.ts";
import { forkWithParentEdit } from "../support/fork-with-parent-edit.ts";

const mockPi = createMockPi();
function fixtureRuntime(cwd: string) {
	const script = fs.readFileSync(path.join(cwd, "bin", "pi"), "utf8").replace(/^#![^\n]*\n/, "");
	fs.writeFileSync(mockPi.runtime.piEntryPath, `import { createRequire } from "node:module"; const require = createRequire(import.meta.url);\n${script}`);
	return mockPi.runtime;
}
const createExternalExecution = (options) => createExternalExecutionImpl({ ...options, runtime: fixtureRuntime(options.cwd) });
const runSingleStep = (step, ctx) => runSingleStepImpl(step, { ...ctx, sessionDir: ctx.sessionDir ?? path.join(ctx.cwd, "sessions"), runtime: fixtureRuntime(ctx.cwd) });
const runExternalBackgroundAttempt = (options) => runExternalBackgroundAttemptImpl({ ...options, runtime: fixtureRuntime(options.cwd) });

const unixOnly = { skip: process.platform === "win32" };

// Fake pi script that implements the reporting protocol.
// It reads --session <file> from args, connects to the control socket, and
// writes session entries directly. The --extension arg (injected by
// runExternalBackgroundAttempt) is silently ignored.
function makeFixtureScript(outcome: "success" | "fail" | "missing-result" | "interrupted", argsPath?: string, initialParentId: string | null = null) {
	return `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
fs.writeFileSync(require("node:path").join(process.cwd(), "child.pid"), String(process.pid));
fs.appendFileSync(require("node:path").join(process.cwd(), "child.pids"), process.pid + "\\n");
${argsPath ? `fs.appendFileSync(${JSON.stringify(`${argsPath}.count`)}, "1\\n"); fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(args)); fs.writeFileSync(${JSON.stringify(`${argsPath}.parent-session-id`)}, process.env.PI_SUBAGENT_PARENT_SESSION_ID ?? ""); fs.writeFileSync(${JSON.stringify(`${argsPath}.control-env`)}, JSON.stringify({ path: process.env.PI_SUBAGENT_PARENT_PATH, ownerPid: process.env.PI_SUBAGENT_OWNER_PID })); if (process.env.PI_SUBAGENT_BASE_AGENT_DIR) fs.writeFileSync(${JSON.stringify(`${argsPath}.settings`)}, fs.readFileSync(require("node:path").join(process.env.PI_CODING_AGENT_DIR, "settings.json")));` : ""}
const sessionFile = args[args.indexOf("--session") + 1];
if (!sessionFile) { console.error("no --session"); process.exit(1); }
if (${JSON.stringify(outcome)} === "missing-result") process.exit(0);
const config = JSON.parse(fs.readFileSync(process.env.PI_COHORT_REPORT_CONFIG, "utf8"));
let sequence = 0;
let reportSequence = 0;
let parentId = ${JSON.stringify(initialParentId)};
const append = entry => {
  const id = "entry-" + (++sequence);
  fs.appendFileSync(sessionFile, JSON.stringify({ id, parentId, ...entry }) + "\\n");
  parentId = id;
};
const report = (kind, extra = {}) => append({
  type: "custom",
  customType: "pi-cohort:execution-report:v1",
  data: { protocolVersion: 1, runId: config.runId, childId: config.childId, attemptId: config.attemptId, kind, sequence: ++reportSequence, timestamp: new Date().toISOString(), ...extra }
});
const socket = net.connect(config.controlSocketPath, () => {
  report("ready");
  append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "background answer" }], api: "fixture", provider: "fixture", model: "fixture", usage: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: ${outcome === "success" ? '"stop"' : '"error"'}, timestamp: Date.now() } });
  report("settled");
  report("result", { outcome: ${JSON.stringify(outcome === "success" ? "success" : outcome === "interrupted" ? "interrupted" : "failed")}, finalOutput: "background answer", stopReason: ${outcome === "success" ? '"stop"' : '"error"'} });
});
let buffer = "";
socket.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) break;
    const request = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    report("control", { action: request.action, state: "requested" });
    report("control", { action: request.action, state: "applied" });
    if (request.action === "shutdown") socket.end(() => process.exit(0));
  }
});
socket.on("error", err => { process.exit(1); });
`;
}

interface BackendLifecycle {
	releases: number;
	closes: number;
	launchError?: string;
	releaseError?: string;
	suppressExitEvidence?: boolean;
	onClose?: (reason: string) => void;
}

function makeBackend(
	name: string,
	binDir: string,
	requests: ExecutionSurfaceRequest[],
	hosts: ReturnType<typeof spawn>[],
	lifecycle?: BackendLifecycle,
): ExecutionBackend {
	return {
		name,
		protocolVersion: 1,
		async detect() { return { available: true, version: "1", capabilities: ["interactive"] }; },
		async launch(request) {
			requests.push(request);
			if (lifecycle?.launchError) throw new Error(lifecycle.launchError);
			const host = spawn(request.command, [...request.args], {
				cwd: request.cwd,
				env: request.environment,
				stdio: ["ignore", "ignore", "ignore"],
			});
			hosts.push(host);
			const exited = once(host, "exit");
			return {
				handle: {
					protocolVersion: 1, backend: name,
					surface: { kind: "fixture", id: "bg-one" },
					display: { label: "background fixture", hint: "durable" },
					data: null,
				},
				events: (async function*() {
					const [status, signal] = await exited;
					if (lifecycle?.suppressExitEvidence) return;
					yield { type: "exited" as const, timestamp: Date.now(), source: "mux" as const, surface: { kind: "fixture", id: "bg-one" }, status, signal };
				})(),
				async reconcile() { return []; },
				async release() {
					if (lifecycle) lifecycle.releases++;
					if (lifecycle?.releaseError) throw new Error(lifecycle.releaseError);
				},
			};
		},
		async reattach() { return { status: "gone" }; },
		async close(_handle, reason) {
			lifecycle?.onClose?.(reason);
			if (lifecycle) lifecycle.closes++;
			if (reason === "explicit_cleanup") {
				for (const request of requests) {
					const pidFile = path.join(request.cwd, "child.pid");
					if (fs.existsSync(pidFile)) {
						const pid = Number(fs.readFileSync(pidFile, "utf8"));
						try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
						for (let i = 0; i < 100; i++) {
							try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") break; throw error; }
							await new Promise(resolve => setTimeout(resolve, 10));
						}
					}
				}
				await cleanupHosts(hosts);
			}
		},
	};
}

async function cleanupHosts(hosts: ReturnType<typeof spawn>[]) {
	await Promise.all(hosts.map(async host => {
		if (host.exitCode !== null || host.signalCode !== null) return;
		const exited = once(host, "exit");
		host.kill("SIGKILL");
		await exited;
	}));
}

function fixtureInvocationCount(argsPath: string): number {
	return fs.readFileSync(`${argsPath}.count`, "utf-8").trim().split("\n").length;
}

function promptTempDir(argsPath: string): string {
	const args = JSON.parse(fs.readFileSync(argsPath, "utf-8")) as string[];
	const promptFlagIndex = Math.max(args.indexOf("--system-prompt"), args.indexOf("--append-system-prompt"));
	assert.notEqual(promptFlagIndex, -1, `expected a system prompt flag in ${JSON.stringify(args)}`);
	const promptPath = args[promptFlagIndex + 1];
	assert.ok(promptPath, "expected a prompt path after the system prompt flag");
	return path.dirname(promptPath);
}

for (const context of ["fresh", "fork"] as const) test(`runExternalBackgroundAttempt: ${context} child with no edits succeeds without a mutation flag`, unixOnly, async () => {
	const tempDir = createTempDir("bg-ext-success-");
	const fork = context === "fork" ? forkWithParentEdit(tempDir) : undefined;
	const binDir = path.join(tempDir, "bin");
	const fixturePath = path.join(binDir, "pi");
	fs.mkdirSync(binDir);
	fs.writeFileSync(fixturePath, makeFixtureScript("success", undefined, fork?.leafId), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const backendName = `fake-bg-success-${process.pid}`;
	const backend = makeBackend(backendName, binDir, requests, hosts);
	const dispose = registerExecutionBackend(backend);
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	const sessionFile = fork?.sessionFile ?? path.join(tempDir, "session-attempt-0.jsonl");
	const abort = new AbortController();

	try {
		const owner = await createExternalExecution({
			runId: "bg-run",
			childId: "worker-0",
			backend,
			cwd: tempDir,
			title: "worker",
			signal: abort.signal,
		});

		const result = await runExternalBackgroundAttempt({
			owner,
			attemptId: "bg-run-0-attempt-0",
			// Include --session so the fixture knows where to write.
			// The task is the last arg; --extension is injected before it by the function.
			args: ["--session", sessionFile, "Task: do something"],
			environment: { ...process.env as Record<string, string>, PATH: process.env.PATH! },
			cwd: tempDir,
			sessionFile,
		});

		await owner.finish("delivered");

		assert.equal(result.exitCode, 0, `expected success but got: ${result.error}`);
		assert.equal(result.observedMutationAttempt, false);
		assert.equal(result.finalOutput, "background answer");
		assert.equal(result.interrupted, false);
		assert.ok(!result.error, `unexpected error: ${result.error}`);
		assert.ok(fs.existsSync(sessionFile), "session file must be created");
		assert.ok(fs.readFileSync(sessionFile, "utf8").includes("background answer"), "session file must contain output");
	} finally {
		process.env.PATH = savedPath;
		dispose();
		abort.abort();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

test("runExternalBackgroundAttempt: failed outcome returns exitCode 1 and non-zero error", unixOnly, async () => {
	const tempDir = createTempDir("bg-ext-fail-");
	const binDir = path.join(tempDir, "bin");
	const fixturePath = path.join(binDir, "pi");
	fs.mkdirSync(binDir);
	fs.writeFileSync(fixturePath, makeFixtureScript("fail"), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const backendName = `fake-bg-fail-${process.pid}`;
	const backend = makeBackend(backendName, binDir, requests, hosts);
	const dispose = registerExecutionBackend(backend);
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	const sessionFile = path.join(tempDir, "session-attempt-0.jsonl");
	const abort = new AbortController();

	try {
		const owner = await createExternalExecution({
			runId: "bg-run-fail",
			childId: "worker-0",
			backend,
			cwd: tempDir,
			title: "worker",
			signal: abort.signal,
		});

		const result = await runExternalBackgroundAttempt({
			owner,
			attemptId: "bg-run-fail-0-attempt-0",
			args: ["--session", sessionFile, "Task: do something that fails"],
			environment: { ...process.env as Record<string, string>, PATH: process.env.PATH! },
			cwd: tempDir,
			sessionFile,
		});

		await owner.finish("retained");

		// A "failed" outcome must map to exitCode 1, not 0.
		assert.equal(result.exitCode, 1, "failed durable outcome must not become exitCode 0");
		assert.equal(result.interrupted, false);
	} finally {
		process.env.PATH = savedPath;
		dispose();
		abort.abort();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

test("runExternalBackgroundAttempt: onChildEvent receives synthesized events from session messages", unixOnly, async () => {
	const tempDir = createTempDir("bg-ext-events-");
	const binDir = path.join(tempDir, "bin");
	const fixturePath = path.join(binDir, "pi");
	fs.mkdirSync(binDir);
	fs.writeFileSync(fixturePath, makeFixtureScript("success"), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const backendName = `fake-bg-events-${process.pid}`;
	const backend = makeBackend(backendName, binDir, requests, hosts);
	const dispose = registerExecutionBackend(backend);
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	const sessionFile = path.join(tempDir, "session-attempt-0.jsonl");
	const abort = new AbortController();
	const events: Array<{ type?: string }> = [];
	const onChildEvent: OnSynthesizedChildEvent = (event) => events.push({ type: event.type });

	try {
		const owner = await createExternalExecution({
			runId: "bg-run-events",
			childId: "worker-0",
			backend,
			cwd: tempDir,
			title: "worker",
			signal: abort.signal,
		});

		await runExternalBackgroundAttempt({
			owner,
			attemptId: "bg-run-events-0-attempt-0",
			args: ["--session", sessionFile, "Task: observe events"],
			environment: { ...process.env as Record<string, string>, PATH: process.env.PATH! },
			cwd: tempDir,
			sessionFile,
			onChildEvent,
		});

		await owner.finish("delivered");

		// The fixture appends one assistant message. The session watcher should
		// call onNewSessionMessage which synthesizes a message_end event.
		const hasMessageEnd = events.some(e => e.type === "message_end");
		assert.ok(hasMessageEnd, `expected message_end event, got: ${JSON.stringify(events)}`);
	} finally {
		process.env.PATH = savedPath;
		dispose();
		abort.abort();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

for (const outcome of ["success", "fail", "interrupted", "missing-result", "malformed-terminal", "warning", "warning-success", "warning-fail"] as const) {
	test(`runSingleStep pauses accepted interruption over durable ${outcome} after real process exit`, unixOnly, async () => {
		const tempDir = createTempDir("bg-interrupt-");
		const binDir = path.join(tempDir, "bin");
		const argsPath = path.join(tempDir, "args.json");
		fs.mkdirSync(binDir);
		const durableOutcome = outcome === "warning-success" ? "success" : outcome === "warning-fail" ? "fail" : outcome === "malformed-terminal" || outcome === "warning" ? "interrupted" : outcome;
		let script = makeFixtureScript(durableOutcome, argsPath).replaceAll("background answer", "rate limit timeout");
		if (outcome === "malformed-terminal") script = script
			.replace(/  report\("result",[^\n]+\n/, "")
			.replace('    if (request.action === "shutdown")', '    if (request.action === "abort") report("result", { outcome: "invalid", finalOutput: "rate limit timeout" });\n    if (request.action === "shutdown")');
		if (outcome === "missing-result") script = script
			.replace('if ("missing-result" === "missing-result") process.exit(0);', "")
			.replace(/  report\("result",[^\n]+\n/, "");
		fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });
		const hosts: ReturnType<typeof spawn>[] = [];
		const requests: ExecutionSurfaceRequest[] = [];
		const lifecycle = { releases: 0, closes: 0, suppressExitEvidence: outcome.startsWith("warning") };
		const name = `bg-interrupt-${outcome}-${process.pid}`;
		const dispose = registerExecutionBackend(makeBackend(name, binDir, requests, hosts, lifecycle));
		let interrupt: (() => void) | undefined;
		try {
			const result = await runSingleStep({
				agent: "worker", task: "Inspect", modelCandidates: ["first", "second"], completionGuard: false,
				inheritProjectContext: false, inheritSkills: false,
			}, {
				previousOutput: "", outputs: {}, placeholder: "", cwd: tempDir, sessionEnabled: true,
				id: "bg-interrupt", childId: "child-interrupt", flatIndex: 0, flatStepCount: 1, outputFile: path.join(tempDir, "output.log"),
				registerInterrupt: callback => { interrupt = callback; },
				onChildEvent: event => { if (event.type === "message_end") interrupt?.(); },
				executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
				executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: name },
			});
			assert.equal(result.exitCode, 0, result.error);
			assert.equal(result.interrupted, true);
			assert.equal(result.modelAttempts.length, 1);
			assert.equal(result.modelAttempts[0].success, true);
			assert.doesNotMatch(result.error ?? "", /External execution (attempt|finish) failed/);
			assert.equal(result.executionSurface.retained, outcome !== "missing-result" && outcome !== "malformed-terminal");
			assert.equal(lifecycle.closes, outcome === "missing-result" || outcome === "malformed-terminal" ? 1 : 0);
			assert.equal(lifecycle.releases, 1);
			assert.equal(requests.length, 1);
			assert.equal(fixtureInvocationCount(argsPath), 1);
			assert.ok(hosts[0].exitCode !== null || hosts[0].signalCode !== null, "host must exit before runSingleStep settles");
			const childPid = Number(fs.readFileSync(path.join(tempDir, "child.pid"), "utf8"));
			assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" }, "direct child must exit before emergency cleanup");
			const session = fs.readFileSync(result.sessionFile, "utf8");
			if (outcome === "missing-result") {
				assert.match(result.error ?? "", /^result_missing/);
				assert.ok(!session.includes('"kind":"result"'), "must not fabricate durable evidence");
			} else if (outcome === "malformed-terminal") {
				assert.match(result.error ?? "", /invalid.*outcome|outcome.*invalid/);
				assert.ok(session.includes('"outcome":"invalid"'), "must not repair malformed durable evidence");
			} else {
				if (outcome.startsWith("warning")) assert.ok(result.error?.includes("Process termination could not be confirmed; manual cleanup may be required."));
				assert.ok(session.includes(`"outcome":"${durableOutcome === "fail" ? "failed" : durableOutcome === "success" ? "success" : "interrupted"}"`), "durable terminal is unchanged");
			}
		} finally {
			dispose();
			await cleanupHosts(hosts);
			removeTempDir(tempDir);
		}
	});
}

for (const scenario of ["fork", "fresh", "missing", "headerless", "untrusted"] as const) {
	test(`runSingleStep stamps supplied external forks before launch: ${scenario}`, unixOnly, async () => {
		const tempDir = createTempDir("bg-external-stamp-");
		const binDir = path.join(tempDir, "bin");
		fs.mkdirSync(binDir);
		const argsPath = path.join(tempDir, "pi-args.json");
		fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript("success", argsPath), { mode: 0o755 });
		const sessionFile = path.join(tempDir, "session-0-attempt-0.jsonl");
		const header = { type: "session", cwd: "/parent-A", parentSession: "parent.jsonl" };
		const history = '{"type":"message", "id":"history", "parentId":null, "message":{"role":"user","timestamp":0,"content":[{"type":"text","text":"prior"}]}}\n';
		if (scenario === "fork") fs.writeFileSync(sessionFile, JSON.stringify(header) + "\n" + history, { mode: 0o600 });
		if (scenario === "untrusted") {
			fs.writeFileSync(sessionFile, JSON.stringify(header) + "\n" + history, { mode: 0o600 });
			fs.chmodSync(sessionFile, 0o644);
		}
		if (scenario === "headerless") fs.writeFileSync(sessionFile, "{}\n", { mode: 0o600 });
		const requests: ExecutionSurfaceRequest[] = [];
		const hosts: ReturnType<typeof spawn>[] = [];
		const name = `bg-stamp-${scenario}-${process.pid}`;
		const backend = makeBackend(name, binDir, requests, hosts);
		const dispose = registerExecutionBackend(backend);
		try {
			const result = await runSingleStep({
				agent: "worker", task: "Inspect", cwd: "{outputs.target}", completionGuard: false,
				inheritProjectContext: false, inheritSkills: false,
				...(scenario === "fresh" ? {} : { sessionFile }),
			}, {
				cwd: tempDir, outputs: { target: { text: tempDir, agent: "producer", stepIndex: 0 } }, previousOutput: "", placeholder: "{previous}",
				sessionEnabled: true, sessionDir: tempDir, id: "stamp", childId: "child-stamp", flatIndex: 0, flatStepCount: 1,
				parentPath: [{ runId: "outer-run", childId: "outer-child" }],
				outputFile: path.join(tempDir, "output.log"),
				onAttemptStart() {
					if (scenario === "fork" || scenario === "untrusted") assert.equal(fs.readFileSync(sessionFile, "utf8"), JSON.stringify({ ...header, cwd: tempDir }) + "\n" + history);
					else assert.equal(fs.existsSync(sessionFile), false, "fresh external attempt is not stamped or pre-created");
				},
				executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
				executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: name },
			});
			if (scenario === "missing" || scenario === "headerless") {
				assert.equal(result.exitCode, 1);
				assert.match(result.error ?? "", /Failed to stamp session header cwd:/);
				assert.equal(requests.length, 0);
			} else if (scenario === "untrusted") {
				assert.equal(result.exitCode, 1);
				assert.equal(result.error, "External execution attempt failed (session_file_untrusted)");
				assert.equal(fs.existsSync(`${argsPath}.count`), false, "an untrusted session file must not start a child");
				assert.deepEqual(result.modelAttempts, []);
			} else {
				assert.equal(result.exitCode, 0, result.error);
				assert.equal(requests.length, 1);
				const controlEnv = JSON.parse(fs.readFileSync(`${argsPath}.control-env`, "utf8"));
				assert.equal(controlEnv.ownerPid, "");
				assert.deepEqual(JSON.parse(controlEnv.path), [{ runId: "outer-run", childId: "outer-child" },
					{ runId: "stamp", childId: "child-stamp", stepIndex: 0, agent: "worker" }]);
			}
		} finally {
			dispose();
			await cleanupHosts(hosts);
			removeTempDir(tempDir);
		}
	});
}

for (const failure of ["attempt", "settings-build"] as const) {
test(`runSingleStep retains the surface after an external ${failure} failure`, unixOnly, async t => {
	// The settings-build case writes the parent's settings.json, so it runs only against the isolated test home.
	const isolated = PINNED_AGENT_DIR === path.join(os.homedir(), ".pi", "agent") && path.basename(path.dirname(os.homedir())).startsWith("pct-");
	if (failure === "settings-build" && !isolated) return t.skip("needs the isolated test home");
	const tempDir = createTempDir("bg-runner-throw-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "pi-args.json");
	fs.mkdirSync(binDir);
	const script = makeFixtureScript("success", argsPath)
		.replace(/  report\("settled"\);\n  report\("result",[^\n]+/, "  socket.end();")
		.replace("cacheWrite: 0, total: 0", "cacheWrite: 0, total: 0.25");
	fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const parentSettingsPath = path.join(PINNED_AGENT_DIR, "settings.json");
	const parentSettings = fs.existsSync(parentSettingsPath) ? fs.readFileSync(parentSettingsPath, "utf-8") : undefined;
	const finishSecret = "SENTINEL_OBSERVER_RELEASE_SECRET";
	const closeReasons: string[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0, releaseError: finishSecret, onClose: reason => closeReasons.push(reason) };
	const backendName = `fake-bg-runner-throw-${process.pid}`;
	const dispose = registerExecutionBackend(makeBackend(backendName, binDir, requests, hosts, lifecycle));
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	try {
		const result = await runSingleStep({
			agent: "worker",
			task: "Exercise the throwing external attempt",
			modelCandidates: ["first"],
			systemPrompt: "runner fixture prompt",
			settings: { quietStartup: true },
			inheritProjectContext: false,
			inheritSkills: false,
		}, {
			previousOutput: "",
			outputs: {},
			placeholder: "",
			cwd: tempDir,
			sessionEnabled: true,
			sessionDir: tempDir,
			id: "bg-runner-throw", childId: "child-throw",
			onAttemptStart: () => {
				if (failure === "settings-build") {
					fs.mkdirSync(PINNED_AGENT_DIR, { recursive: true });
					fs.writeFileSync(parentSettingsPath, "{ invalid json");
				}
			},
			flatIndex: 0,
			parentSessionLabel: "P",
			parentSessionId: "parent-session-id",
			flatStepCount: 1,
			outputFile: path.join(tempDir, "output-0.log"),
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: backendName },
			projectTrust: { trusted: true, root: tempDir },
		});

		assert.equal(result.exitCode, 1);
		if (failure === "settings-build") {
			assert.match(result.error ?? "", /^Cannot apply the child's settings override: .+\nExternal execution finish failed$/);
		} else {
			assert.equal(result.error, "External execution attempt failed (result_missing)\nExternal execution finish failed");
		}
		assert.ok(!result.error.includes(finishSecret), `must not leak backend finish errors: ${result.error}`);
		assert.equal(result.executionSurface?.retained, true);
		assert.equal(result.executionSurface?.handle.backend, backendName);
		assert.equal(lifecycle.releases, 1);
		assert.equal(requests.length, 1);
		if (failure === "settings-build") {
			assert.equal(fs.existsSync(`${argsPath}.count`), false, "a settings-build failure must not launch a child");
			assert.deepEqual(result.modelAttempts, []);
			assert.equal(result.attemptedModels, undefined);
			assert.ok(hosts.every(host => host.exitCode !== null || host.signalCode !== null), "the unused host must exit before finalization");
			assert.ok(closeReasons.every(reason => reason === "explicit_cleanup"), "an unused host may need cleanup but must not be marked delivered");
		} else {
			assert.equal(lifecycle.closes, 0);
			assert.equal(fixtureInvocationCount(argsPath), 1, "must not fall back to native execution");
			assert.deepEqual(result.modelAttempts.map(({ success, usage }) => ({ success, cost: usage.cost })), [{ success: false, cost: 0.25 }]);
			assert.deepEqual(result.attemptedModels, ["first"]);
			assert.equal(fs.existsSync(promptTempDir(argsPath)), false);
			const childArgs = JSON.parse(fs.readFileSync(argsPath, "utf-8")) as string[];
			assert.equal(childArgs[childArgs.indexOf("--name") + 1], "worker child- from P");
			assert.ok(childArgs.includes("--approve"));
			assert.equal(fs.readFileSync(`${argsPath}.parent-session-id`, "utf-8"), "parent-session-id");
			assert.equal(JSON.parse(fs.readFileSync(`${argsPath}.settings`, "utf-8")).quietStartup, true);
		}
	} finally {
		if (failure === "settings-build") {
			if (parentSettings === undefined) fs.rmSync(parentSettingsPath, { force: true });
			else fs.writeFileSync(parentSettingsPath, parentSettings);
		}
		process.env.PATH = savedPath;
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});
}

for (const failure of ["backend launch", "live status write", "disconnect before host_ready", "disconnect after host_ready"] as const) test(`runSingleStep records no attempt after external startup failure: ${failure}`, unixOnly, async t => {
	const tempDir = createTempDir("bg-runner-startup-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "pi-args.json");
	const startupSecret = "SENTINEL_BACKEND_STARTUP_SECRET (result_missing)";
	fs.mkdirSync(binDir);
	fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript("success", argsPath), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const launchFailed = failure === "backend launch";
	const publishFailed = failure === "live status write";
	const afterReady = failure === "disconnect after host_ready";
	let hostSocket: net.Socket | undefined;
	let closedBeforeControl = false;
	if (afterReady) {
		const listen = net.Server.prototype.listen;
		t.mock.method(net.Server.prototype, "listen", function (this: net.Server, socketPath: string, callback: () => void) {
			if (path.basename(socketPath) === "host.sock") this.once("connection", socket => { hostSocket = socket; });
			if (path.basename(socketPath) !== "control.sock") return listen.call(this, socketPath, callback);
			// Control setup only starts after host_ready; release it after the controller sees the close.
			assert.ok(hostSocket);
			hostSocket.once("close", () => { closedBeforeControl = true; listen.call(this, socketPath, callback); });
			hostSocket.destroy();
			return this;
		});
	}
	const closeReasons: string[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0, launchError: launchFailed ? startupSecret : undefined, onClose: reason => closeReasons.push(reason) };
	const backendName = `fake-bg-runner-startup-${process.pid}`;
	const backend = makeBackend(backendName, binDir, requests, hosts, lifecycle);
	const dispose = registerExecutionBackend(launchFailed || publishFailed ? backend : {
		...backend,
		launch: request => backend.launch({ ...request, command: process.execPath, args: ["-e", `
			const { socketPath, runId, childId } = JSON.parse(require("node:fs").readFileSync(process.env.PI_COHORT_CHILD_HOST_CONFIG, "utf8"));
			const socket = require("node:net").connect(socketPath, () => {
				if (${afterReady}) socket.write(JSON.stringify({ protocolVersion: 1, kind: "host_ready", runId, childId }) + "\\n");
				else socket.end();
			});
		`] }),
	});
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	try {
		const result = await runSingleStep({
			agent: "worker",
			task: "Exercise external startup failure",
			modelCandidates: ["first", "second"],
			inheritProjectContext: false,
			inheritSkills: false,
		}, {
			previousOutput: "",
			outputs: {},
			placeholder: "",
			cwd: tempDir,
			sessionEnabled: true,
			id: "bg-runner-startup", childId: "child-startup",
			onBackend(_backend, _task, surface) {
				if (publishFailed && surface) throw new Error("status write failed");
			},
			flatIndex: 0,
			flatStepCount: 1,
			outputFile: path.join(tempDir, "output-0.log"),
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: backendName },
		});

		assert.equal(result.exitCode, 1);
		assert.equal(requests.length, 1);
		if (afterReady) assert.equal(closedBeforeControl, true);
		assert.equal(fs.existsSync(`${argsPath}.count`), false, "must not launch a child or fall back to native execution");
		assert.deepEqual(result.modelAttempts ?? [], []);
		assert.equal(result.attemptedModels, undefined);
		if (launchFailed) {
			assert.equal(result.error, "External execution startup failed");
			assert.ok(!result.error.includes(startupSecret));
			assert.equal(result.executionSurface, undefined);
			assert.equal(lifecycle.releases, 0);
			assert.equal(lifecycle.closes, 0);
		} else if (publishFailed) {
			assert.equal(result.error, "External execution attempt failed");
			// The unused host cannot acknowledge shutdown before host_ready.
			assert.deepEqual(closeReasons, ["explicit_cleanup"]);
			assert.equal(result.executionSurface?.retained, false);
			assert.equal(lifecycle.releases, 1);
		} else {
			assert.match(result.error ?? "", /^External execution attempt failed/);
			assert.doesNotMatch(result.error ?? "", /child host disconnected/);
		}
	} finally {
		process.env.PATH = savedPath;
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

test("runSingleStep treats an external output-save EISDIR as a retained failed leaf", unixOnly, async () => {
	const tempDir = createTempDir("bg-runner-output-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "pi-args.json");
	const outputPath = path.join(tempDir, "output-target");
	fs.mkdirSync(binDir);
	fs.mkdirSync(outputPath);
	fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript("success", argsPath), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0 };
	const backendName = `fake-bg-runner-output-${process.pid}`;
	const dispose = registerExecutionBackend(makeBackend(backendName, binDir, requests, hosts, lifecycle));
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	try {
		const result = await runSingleStep({
			agent: "worker",
			task: "Exercise output persistence failure",
			systemPrompt: "runner fixture prompt",
			inheritProjectContext: false,
			inheritSkills: false,
			outputMode: "file-only",
			outputPath,
			completionGuard: false,
		}, {
			previousOutput: "",
			outputs: {},
			placeholder: "",
			cwd: tempDir,
			sessionEnabled: true,
			sessionDir: tempDir,
			id: "bg-runner-output", childId: "child-output",
			flatIndex: 0,
			flatStepCount: 1,
			outputFile: path.join(tempDir, "output-0.log"),
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: backendName },
		});

		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /EISDIR|illegal operation on a directory/);
		assert.equal(result.output, `Output file error: ${outputPath}\n${result.error}\n\nFull reply not preserved (artifact output disabled)`);
		assert.equal(fs.readFileSync(path.join(tempDir, "output-0.log"), "utf8"), result.output);
		assert.equal(result.executionSurface?.retained, true);
		assert.equal(result.executionSurface?.handle.backend, backendName);
		assert.equal(lifecycle.releases, 1);
		assert.equal(lifecycle.closes, 0);
		assert.equal(requests.length, 1);
		assert.equal(fixtureInvocationCount(argsPath), 1, "must not fall back to native execution");
		assert.equal(fs.existsSync(promptTempDir(argsPath)), false);
	} finally {
		process.env.PATH = savedPath;
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

test("runSingleStep retains an external leaf when its async output file cannot be persisted", unixOnly, async t => {
	for (const outputMode of ["inline", "file-only"] as const) await t.test(outputMode, async () => {
	const tempDir = createTempDir("bg-runner-async-output-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "pi-args.json");
	const secretPath = path.join(tempDir, "SENTINEL_PRIVATE_OUTPUT_PATH");
	const outputFile = path.join(secretPath, "output-0.log");
	fs.mkdirSync(binDir);
	fs.mkdirSync(secretPath);
	fs.mkdirSync(outputFile);
	fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript("success", argsPath), { mode: 0o755 });

	const requests: ExecutionSurfaceRequest[] = [];
	const hosts: ReturnType<typeof spawn>[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0 };
	const backendName = `fake-bg-runner-async-output-${process.pid}`;
	const dispose = registerExecutionBackend(makeBackend(backendName, binDir, requests, hosts, lifecycle));
	const savedPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

	try {
		const result = await runSingleStep({
			agent: "worker",
			task: "Exercise async output persistence failure",
			outputMode,
			...(outputMode === "file-only" ? { outputPath: path.join(tempDir, "requested.md") } : {}),
			systemPrompt: "runner fixture prompt",
			inheritProjectContext: false,
			inheritSkills: false,
			completionGuard: false,
		}, {
			previousOutput: "",
			outputs: {},
			placeholder: "",
			cwd: tempDir,
			sessionEnabled: true,
			id: "bg-runner-async-output", childId: "child-async-output",
			flatIndex: 0,
			flatStepCount: 1,
			outputFile,
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: backendName },
		});

		assert.equal(result.output, outputMode === "file-only"
			? "Full reply not preserved (artifact output disabled)"
			: "background answer");
		if (outputMode === "file-only") assert.equal(fs.readFileSync(path.join(tempDir, "requested.md"), "utf8"), "background answer");
		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "External execution output persistence failed");
		assert.ok(!result.error.includes(secretPath), `must not leak output paths: ${result.error}`);
		assert.equal(result.executionSurface?.retained, true);
		assert.equal(result.executionSurface?.handle.backend, backendName);
		assert.equal(lifecycle.releases, 1);
		assert.equal(lifecycle.closes, 0);
		assert.equal(requests.length, 1);
		assert.equal(fixtureInvocationCount(argsPath), 1, "must not fall back to native execution");
		assert.equal(fs.existsSync(promptTempDir(argsPath)), false);
	} finally {
		process.env.PATH = savedPath;
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
	});
});

test("runSingleStep preserves the external disposition when artifact writes or finish fail", unixOnly, async t => {
	for (const target of ["output", "metadata", "child-failure", "finish-failure", "rewrite"] as const) await t.test(target, async t => {
		const tempDir = createTempDir(`bg-runner-artifact-${target}-`);
		const binDir = path.join(tempDir, "bin");
		const argsPath = path.join(tempDir, "pi-args.json");
		const artifactsDir = path.join(tempDir, "artifacts");
		const runId = `bg-runner-artifact-${target}`;
		const artifactPaths = getArtifactPaths(artifactsDir, runId, "worker");
		fs.mkdirSync(binDir);
		fs.mkdirSync(artifactsDir);
		if (target === "output" || target === "metadata") fs.mkdirSync(target === "output" ? artifactPaths.outputPath : artifactPaths.metadataPath);
		fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript(target === "child-failure" ? "fail" : "success", argsPath), { mode: 0o755 });

		const requests: ExecutionSurfaceRequest[] = [];
		const hosts: ReturnType<typeof spawn>[] = [];
		const lifecycle: BackendLifecycle = { releases: 0, closes: 0 };
		if (target === "finish-failure") lifecycle.releaseError = "SENTINEL_FINISH_SECRET";
		const rename = fs.renameSync;
		let rewrites = 0;
		const hook = t.mock.method(fs, "renameSync", (from, to) => {
			if (to === artifactPaths.metadataPath) {
				rewrites++;
				if (target === "rewrite") throw new Error("private rename failure");
			}
			return rename(from, to);
		});
		syncBuiltinESMExports();
		t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
		const backendName = `fake-bg-runner-artifact-${target}-${process.pid}`;
		const dispose = registerExecutionBackend(makeBackend(backendName, binDir, requests, hosts, lifecycle));
		const savedPath = process.env.PATH;
		process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

		try {
			const result = await runSingleStep({
				agent: "worker",
				task: `Exercise artifact ${target} persistence failure`,
				outputMode: "file-only",
				outputPath: path.join(tempDir, "requested.md"),
				inheritProjectContext: false,
				inheritSkills: false,
				completionGuard: false,
			}, {
				previousOutput: "",
				outputs: {},
				placeholder: "",
				cwd: tempDir,
				sessionEnabled: true,
				artifactsDir,
				artifactConfig: {
					enabled: true,
					includeInput: true,
					includeOutput: true,
					includeJsonl: false,
					includeMetadata: true,
					cleanupDays: 1,
				},
				sessionDir: tempDir,
				id: runId, childId: "child-artifact",
				flatIndex: 0,
				flatStepCount: 1,
				outputFile: path.join(tempDir, "output-0.log"),
				executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
				executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: backendName },
			});

			assert.equal(result.exitCode, 1);
			assert.equal(result.output, target === "output"
				? `Full reply not preserved (artifact write failed: ${result.error})`
				: `Full reply preserved at ${artifactPaths.outputPath}`);
			assert.equal(fs.readFileSync(path.join(tempDir, "output-0.log"), "utf8"), result.output);
			if (target !== "output") assert.equal(fs.readFileSync(artifactPaths.outputPath, "utf8"), "background answer");
			if (target === "child-failure") assert.equal(fs.existsSync(path.join(tempDir, "requested.md")), false);
			if (target === "finish-failure") {
				assert.equal(result.error, "External execution finish failed");
				assert.equal(fs.readFileSync(path.join(tempDir, "requested.md"), "utf8"), "background answer");
				assert.ok(!result.output.includes("Output saved to:"));
			}
			assert.ok(result.error, "artifact write failure must produce a controlled failed result");
			if (target === "output" || target === "metadata") assert.equal(rewrites, 0);
			else {
				assert.equal(rewrites, 1);
				const metadata = JSON.parse(fs.readFileSync(artifactPaths.metadataPath, "utf8"));
				assert.equal(metadata.exitCode, target === "rewrite" ? 0 : 1);
				assert.deepEqual(metadata.executionSurface, target === "rewrite" ? { handle: result.executionSurface.handle } : result.executionSurface);
			}
			if (target === "rewrite") {
				assert.equal(result.error, "External execution output persistence failed");
				assert.equal(fs.readdirSync(artifactsDir).some(file => file.endsWith(".tmp")), false);
			}
			assert.equal(result.executionSurface?.retained, target !== "rewrite");
			assert.equal(result.executionSurface?.handle.backend, backendName);
			assert.equal(lifecycle.releases, 1);
			assert.equal(lifecycle.closes, target === "finish-failure" || target === "rewrite" ? 1 : 0);
			assert.equal(requests.length, 1);
			assert.equal(fixtureInvocationCount(argsPath), 1, "must not fall back to native execution");
		} finally {
			process.env.PATH = savedPath;
			dispose();
			await cleanupHosts(hosts);
			removeTempDir(tempDir);
		}
	});
});

test("accepted interruption repeats retained finish without more cleanup", unixOnly, async () => {
	const tempDir = createTempDir("bg-repeat-retained-");
	const binDir = path.join(tempDir, "bin");
	fs.mkdirSync(binDir);
	fs.writeFileSync(path.join(binDir, "pi"), makeFixtureScript("interrupted"), { mode: 0o755 });
	const hosts: ReturnType<typeof spawn>[] = [];
	const requests: ExecutionSurfaceRequest[] = [];
	const lifecycle = { releases: 0, closes: 0 };
	const backend = makeBackend(`bg-repeat-${process.pid}`, binDir, requests, hosts, lifecycle);
	try {
		const owner = await createExternalExecution({ runId: "repeat", childId: "worker", backend, cwd: tempDir, title: "worker", signal: new AbortController().signal });
		const sessionFile = path.join(tempDir, "session.jsonl");
		const result = await runExternalBackgroundAttempt({ owner, attemptId: "repeat-0", args: ["--session", sessionFile, "Inspect"], environment: process.env, cwd: tempDir, sessionFile });
		assert.equal(result.exitCode, 0);
		assert.equal(result.interrupted, true);
		assert.ok(hosts[0].exitCode !== null || hosts[0].signalCode !== null, "host exit precedes attempt settlement");
		const pid = Number(fs.readFileSync(path.join(tempDir, "child.pid"), "utf8"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		const before = { ...lifecycle };
		const first = await owner.finish("retained");
		assert.strictEqual(await owner.finish("retained"), first);
		assert.deepEqual(first, { handle: owner.surface, retained: true });
		await assert.rejects(owner.finish("delivered"), /already finishing as retained/);
		assert.deepEqual(lifecycle, before);
	} finally {
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

for (const mode of ["sequential", "static", "dynamic", "user-abort", "launch", "publish", "finish"] as const) {
	const failure = mode === "launch" || mode === "publish" || mode === "finish";
	test(failure ? `runner persists surface disposition after ${mode} failure` : `runner persists mixed completed and warning-paused children for ${mode}`, unixOnly, async () => {
		const tempDir = createTempDir("bg-runner-mixed-");
		const binDir = path.join(tempDir, "bin");
		fs.mkdirSync(binDir);
		const warning = "Process termination could not be confirmed; manual cleanup may be required.";
		const argsPath = path.join(tempDir, "args.json");
		let script = makeFixtureScript("success", argsPath)
			.replace('const sessionFile =', 'if (process.env.PI_SUBAGENT_STRUCTURED_OUTPUT_CAPTURE) fs.writeFileSync(process.env.PI_SUBAGENT_STRUCTURED_OUTPUT_CAPTURE, JSON.stringify({ status: "success", value: { items: ["complete", "pause-one", "pause-two"] } }));\nconst sessionFile =')
			.replace('outcome: "success"', 'outcome: args.at(-1).includes("pause") ? "interrupted" : "success"');
		if (mode === "user-abort") {
			const terminal = 'append({ type: "message", message: { role: "assistant", content: [], api: "fixture", provider: "fixture", model: "fixture", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "error", errorMessage: "This operation was aborted", timestamp: Date.now() } }); report("settled"); report("result", { outcome: "interrupted", finalOutput: "", stopReason: "error", error: "This operation was aborted" });';
			script = makeFixtureScript("success", argsPath)
				.replace(/  append\(\{ type: "message"[^\n]+\n  report\("settled"\);\n  report\("result",[^\n]+/, '  append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "bash", arguments: { command: "sleep 60" } }], api: "fixture", provider: "fixture", model: "fixture", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now() } }); fs.writeFileSync("abort-ready", "1");')
				.replace('    if (request.action === "shutdown")', `    if (request.action === "abort") { ${terminal} }\n    if (request.action === "shutdown")`);
		}
		fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });
		const step = (task: string) => ({ agent: "worker", task, completionGuard: false, inheritProjectContext: false, inheritSkills: false, modelCandidates: ["first", "second"] });
		const steps = failure ? [step("complete")] : mode === "user-abort" ? [step("running tool"), step("unreachable")] : mode === "sequential"
			? [step("complete"), { parallel: [step("pause-one"), step("pause-two")], concurrency: 2, failFast: true }, step("unreachable")]
			: mode === "static" ? [{ parallel: [step("complete"), step("pause-one"), step("pause-two")], concurrency: 3, failFast: true }]
			: [{ ...step("produce"), outputName: "items", structuredOutputSchema: { type: "object" } }, { expand: { from: { output: "items", path: "/items" }, item: "target", maxItems: 3 }, parallel: step("{target}"), collect: { as: "collected" }, concurrency: 3, failFast: true }];
		const resultPath = path.join(tempDir, "result.json");
		const configPath = path.join(tempDir, "config.json");
		const runnerPath = path.resolve("src/runs/background/subagent-runner.ts");
		const backendName = `mixed-${mode}`;
		const artifactsDir = path.join(tempDir, "artifacts");
		fs.writeFileSync(configPath, JSON.stringify({ id: backendName, steps, resultPath, artifactsDir, cwd: tempDir, placeholder: "{previous}", asyncDir: tempDir, sessionDir: path.join(tempDir, "sessions"), runtime: fixtureRuntime(tempDir), executionBackends: { protocolVersion: 1, registrations: [], userPreference: backendName } }));
		const entryPath = path.join(tempDir, "runner.mjs");
		fs.writeFileSync(entryPath, `import assert from "node:assert/strict"; import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process"; import { once } from "node:events"; import { syncBuiltinESMExports } from "node:module";
import { registerExecutionBackend } from ${JSON.stringify(pathToFileURL(path.resolve("src/execution-backend/registry.ts")).href)};
${cleanupHosts.toString()}
${makeBackend.toString()}
const hosts = [], requests = [], lifecycle = {
 releases: 0, closes: 0, suppressExitEvidence: ${!failure && mode !== "user-abort"},
 launchError: ${mode === "launch"} && "launch failed", releaseError: ${mode === "finish"} && "release failed",
 onClose: reason => fs.appendFileSync("close.log", reason + "\\n"),
};
${mode === "user-abort" ? 'const interruptTimer = setInterval(() => { if (fs.existsSync("abort-ready")) { clearInterval(interruptTimer); fs.writeFileSync("interrupt-request-" + JSON.parse(fs.readFileSync("status.json", "utf8")).runId + ".json", JSON.stringify({ targetId: JSON.parse(fs.readFileSync("status.json", "utf8")).runId, requestedAt: Date.now() })); process.kill(process.pid, "SIGUSR2"); } }, 10);' : ''}
registerExecutionBackend(makeBackend(${JSON.stringify(backendName)}, "", requests, hosts, lifecycle));
const rename = fs.renameSync;
let checkedPause = false, failPublish = ${mode === "publish"};
fs.renameSync = (from, to) => {
 if (to === ${JSON.stringify(path.join(tempDir, "status.json"))}) {
  const status = JSON.parse(fs.readFileSync(from, "utf8"));
  if (failPublish && status.steps[0].executionSurface) {
   failPublish = false;
   throw new Error("status write failed");
  }
  if (!checkedPause && status.state === "paused") {
   checkedPause = true;
   for (const host of hosts) assert.ok(host.exitCode !== null || host.signalCode !== null, "every host exits before paused publication");
   for (const pid of fs.readFileSync(${JSON.stringify(path.join(tempDir, "child.pids"))}, "utf8").trim().split("\\n")) {
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" }, "every direct child exits before paused publication");
   }
  }
 }
 return rename(from, to);
};
syncBuiltinESMExports();
process.argv[1] = ${JSON.stringify(runnerPath)}; process.argv[2] = ${JSON.stringify(configPath)};
await import(${JSON.stringify(pathToFileURL(runnerPath).href)});
`);
		const runner = spawn(process.execPath, [entryPath], { cwd: tempDir, stdio: ["ignore", "pipe", "pipe"] });
		const watchdog = setTimeout(() => runner.kill("SIGKILL"), 45_000);
		runner.once("exit", () => clearTimeout(watchdog));
		let stderr = "";
		runner.stderr.on("data", chunk => { stderr += chunk; });
		try {
			const [code] = await once(runner, "exit");
			assert.equal(code, 0, stderr);
			const result = JSON.parse(fs.readFileSync(resultPath, "utf8"));
			const status = JSON.parse(fs.readFileSync(path.join(tempDir, "status.json"), "utf8"));
			if (mode === "launch") {
				assert.equal(fs.existsSync(getArtifactPaths(artifactsDir, backendName, "worker").metadataPath), false);
			} else for (const child of result.results) {
				if (child.skipped) continue;
				const metadata = JSON.parse(fs.readFileSync(child.artifactPaths.metadataPath, "utf8"));
				assert.equal(metadata.exitCode, failure ? 1 : 0);
				assert.deepEqual(metadata.executionSurface, child.executionSurface);
			}
			if (failure) {
				const [leaf] = status.steps;
				assert.equal(leaf.status, "failed");
				assert.equal(leaf.exitCode, 1);
				assert.deepEqual(leaf.executionSurface, result.results[0].executionSurface);
				if (mode === "launch") {
					assert.equal(leaf.error, "External execution startup failed");
					assert.equal("executionSurface" in leaf, false);
				} else {
					assert.equal(leaf.error, mode === "finish" ? "External execution finish failed" : "External execution attempt failed");
					assert.equal(leaf.executionSurface.retained, mode === "finish");
					assert.equal(fs.readFileSync(path.join(tempDir, "close.log"), "utf8"), mode === "finish" ? "delivered\n" : "explicit_cleanup\n");
				}
				return;
			}
			assert.equal(result.state, "paused", JSON.stringify(result));
			assert.equal(result.exitCode, 0);
			assert.equal(status.state, "paused");
			const affected = result.results.filter(child => child.interrupted);
			assert.equal(affected.length, mode === "user-abort" ? 1 : 2);
			for (const paused of affected) {
				const pausedIndex = result.results.indexOf(paused);
				assert.equal(paused.interrupted, true);
				if (mode === "user-abort") assert.equal(paused.error, "This operation was aborted");
				else {
					assert.ok(paused.error.includes(warning));
					assert.ok(result.summary.includes(`Child ${pausedIndex + 1} (${paused.agent}): ${paused.error}`), result.summary);
				}
				assert.equal(paused.executionSurface.retained, true);
				assert.equal(paused.modelAttempts.length, 1);
				assert.equal(paused.modelAttempts[0].success, true);
				assert.equal(status.steps[pausedIndex].status, "paused");
				assert.deepEqual(status.steps[pausedIndex].executionSurface, paused.executionSurface);
				assert.equal(status.steps[pausedIndex].interrupted, undefined);
				assert.equal(status.steps[pausedIndex].error, paused.error);
			}
			if (mode === "user-abort") {
				const entries = fs.readFileSync(affected[0].sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
				const applied = entries.findIndex(entry => entry.data?.action === "abort" && entry.data?.state === "applied");
				const terminalMessage = entries.findIndex(entry => entry.message?.errorMessage === "This operation was aborted");
				assert.ok(applied >= 0 && terminalMessage > applied);
				assert.equal(entries[terminalMessage].message.stopReason, "error");
				assert.equal(entries.filter(entry => entry.data?.kind === "result").length, 1);
			}
			for (const completed of result.results.filter(child => !child.interrupted)) {
				assert.equal(completed.success, true);
				assert.equal(completed.interrupted, undefined);
			}
			assert.equal(fixtureInvocationCount(argsPath), mode === "dynamic" ? 4 : mode === "user-abort" ? 1 : 3);
			assert.doesNotMatch(JSON.stringify(result), /External execution (attempt|finish) failed/);
		} finally {
			if (runner.exitCode === null) runner.kill("SIGKILL");
			removeTempDir(tempDir);
		}
	});
}

for (const setupFails of [false, true]) test(setupFails
	? "fallback setup failure preserves the paid attempt without launching or recording another"
	: "noninterrupted fallback reuses the host and closes only after output persistence", unixOnly, async t => {
	const tempDir = createTempDir("bg-fallback-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "args.json");
	const outputFile = path.join(tempDir, "output.log");
	fs.mkdirSync(binDir);
	const script = makeFixtureScript("success", argsPath)
		.replace('outcome: "success"', 'outcome: args.includes("first") ? "failed" : "success", error: args.includes("first") ? "rate limit timeout" : ""')
		.replaceAll('"background answer"', 'args.includes("first") ? "rate limit timeout" : "background answer"')
		.replace('cacheWrite: 0, total: 0', 'cacheWrite: 0, total: args.includes("first") ? 0.25 : 0');
	fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });
	const hosts: ReturnType<typeof spawn>[] = [];
	const requests: ExecutionSurfaceRequest[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0, onClose(reason) {
		assert.equal(reason, "delivered");
		assert.match(fs.readFileSync(outputFile, "utf8"), /background answer$/);
	} };
	const name = `bg-fallback-${process.pid}`;
	const dispose = registerExecutionBackend(makeBackend(name, binDir, requests, hosts, lifecycle));
	const setupError = "Cannot write fallback prompt";
	let restorePromptWrite: (() => void) | undefined;
	try {
		const result = await runSingleStep({ agent: "worker", task: "Inspect", modelCandidates: ["first", "second"], systemPrompt: "fixture prompt", completionGuard: false, inheritProjectContext: false, inheritSkills: false }, {
			previousOutput: "", outputs: {}, placeholder: "", cwd: tempDir, sessionEnabled: true,
			id: "fallback", childId: "child-fallback", flatIndex: 0, flatStepCount: 1, outputFile,
			onAttemptStart: ({ model }) => {
				if (!setupFails || model !== "second") return;
				const write = fs.writeFileSync;
				const promptWrite = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
					const [file] = args;
					if (typeof file === "string" && path.basename(file) === "worker.md") throw new Error(setupError);
					return write(...args);
				});
				syncBuiltinESMExports();
				restorePromptWrite = () => { promptWrite.mock.restore(); syncBuiltinESMExports(); };
			},
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: name },
		});
		assert.equal(result.exitCode, setupFails ? 1 : 0, result.error);
		assert.equal(result.error, setupFails ? setupError : undefined);
		assert.equal(requests.length, 1);
		assert.equal(fixtureInvocationCount(argsPath), setupFails ? 1 : 2);
		assert.deepEqual(result.modelAttempts.map(({ model, success, usage }) => ({ model, success, cost: usage.cost })), setupFails
			? [{ model: "first", success: false, cost: 0.25 }]
			: [{ model: "first", success: false, cost: 0.25 }, { model: "second", success: true, cost: 0 }]);
		assert.deepEqual(result.attemptedModels, setupFails ? ["first"] : ["first", "second"]);
		if (!setupFails) assert.equal(result.interrupted, false);
		assert.equal(lifecycle.closes, setupFails ? 0 : 1);
		assert.equal(lifecycle.releases, 1);
		assert.equal(result.executionSurface.retained, setupFails);
	} finally {
		restorePromptWrite?.();
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});

for (const modelCandidates of [["only"], ["first", "second"]]) {
	test(`a child whose pi never reports ready fails at the start deadline without another model attempt (${modelCandidates.length} candidate(s))`, unixOnly, async () => {
		const tempDir = createTempDir("bg-start-deadline-");
		const binDir = path.join(tempDir, "bin");
		const argsPath = path.join(tempDir, "args.json");
		fs.mkdirSync(binDir);
		// The fixture stops short of its ready report and stays alive.
		const script = `${makeFixtureScript("success", argsPath).split("const config = JSON.parse")[0]}setInterval(() => {}, 1000);\n`;
		fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });
		const hosts: ReturnType<typeof spawn>[] = [];
		const requests: ExecutionSurfaceRequest[] = [];
		const closeReasons: string[] = [];
		const lifecycle: BackendLifecycle = { releases: 0, closes: 0, onClose(reason) { closeReasons.push(reason); } };
		const name = `bg-start-deadline-${modelCandidates.length}-${process.pid}`;
		const dispose = registerExecutionBackend(makeBackend(name, binDir, requests, hosts, lifecycle));
		try {
			const result = await runSingleStep({ agent: "worker", task: "Inspect", modelCandidates, completionGuard: false, inheritProjectContext: false, inheritSkills: false }, {
				previousOutput: "", outputs: {}, placeholder: "", cwd: tempDir, sessionEnabled: true,
				id: "start-deadline", childId: "child-start-deadline", flatIndex: 0, flatStepCount: 1, outputFile: path.join(tempDir, "output.log"),
				controlConfig: { ...DEFAULT_CONTROL_CONFIG, startDeadlineMs: 400 },
				executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
				executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: name },
			});
			assert.equal(result.exitCode, 1);
			assert.equal(result.error, "Subagent killed: pi did not start its session within the start deadline (startDeadlineMs=400ms).");
			assert.deepEqual(closeReasons, ["explicit_cleanup"]);
			assert.equal(fixtureInvocationCount(argsPath), 1);
			assert.equal(result.executionSurface.retained, false);
			assert.deepEqual(result.modelAttempts.map(({ model, success, exitCode, error }) => ({ model, success, exitCode, error })), [
				{ model: modelCandidates[0], success: false, exitCode: 1, error: result.error },
			]);
			assert.deepEqual(result.attemptedModels, [modelCandidates[0]]);
		} finally {
			dispose();
			await cleanupHosts(hosts);
			removeTempDir(tempDir);
		}
	});
}

test("a fallback attempt that never reports ready is recorded as the last model attempt", unixOnly, async () => {
	const tempDir = createTempDir("bg-sd-fallback-");
	const binDir = path.join(tempDir, "bin");
	const argsPath = path.join(tempDir, "args.json");
	fs.mkdirSync(binDir);
	// The first model fails with a retryable error; the second stops short of its ready report and stays alive.
	const script = makeFixtureScript("success", argsPath)
		.replace('report("ready");', 'if (args.includes("second")) { setInterval(() => {}, 1000); return; }\n  report("ready");')
		.replace('outcome: "success"', 'outcome: "failed", error: "rate limit"')
		.replaceAll('"background answer"', '"rate limit"');
	fs.writeFileSync(path.join(binDir, "pi"), script, { mode: 0o755 });
	const hosts: ReturnType<typeof spawn>[] = [];
	const requests: ExecutionSurfaceRequest[] = [];
	const closeReasons: string[] = [];
	const lifecycle: BackendLifecycle = { releases: 0, closes: 0, onClose(reason) { closeReasons.push(reason); } };
	const name = `bg-sd-fallback-${process.pid}`;
	const dispose = registerExecutionBackend(makeBackend(name, binDir, requests, hosts, lifecycle));
	try {
		const result = await runSingleStep({ agent: "worker", task: "Inspect", modelCandidates: ["first", "second"], completionGuard: false, inheritProjectContext: false, inheritSkills: false }, {
			previousOutput: "", outputs: {}, placeholder: "", cwd: tempDir, sessionEnabled: true,
			id: "sd-fallback", childId: "child-sd-fallback", flatIndex: 0, flatStepCount: 1, outputFile: path.join(tempDir, "output.log"),
			controlConfig: { ...DEFAULT_CONTROL_CONFIG, startDeadlineMs: 400 },
			executionBackendCoordinator: createDetachedExecutionBackendCoordinator({ protocolVersion: 1, registrations: [] }),
			executionBackendConfig: { protocolVersion: 1, registrations: [], userPreference: name },
		});
		const deadlineError = "Subagent killed: pi did not start its session within the start deadline (startDeadlineMs=400ms).";
		assert.equal(result.exitCode, 1);
		assert.equal(result.error, deadlineError);
		assert.deepEqual(result.modelAttempts.map(({ model, success }) => ({ model, success })), [
			{ model: "first", success: false },
			{ model: "second", success: false },
		]);
		assert.equal(result.modelAttempts[1].error, deadlineError);
		assert.deepEqual(result.attemptedModels, ["first", "second"]);
		assert.deepEqual(closeReasons, ["explicit_cleanup"]);
		assert.equal(fixtureInvocationCount(argsPath), 2);
	} finally {
		dispose();
		await cleanupHosts(hosts);
		removeTempDir(tempDir);
	}
});
