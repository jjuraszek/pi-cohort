import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test } from "node:test";
import { createMockPi } from "../support/mock-pi.ts";
import { forkWithParentEdit } from "../support/fork-with-parent-edit.ts";
import type { RunnerStep } from "../../src/runs/shared/parallel-utils.ts";
import { RUN_STATE_ROOT_DIR, type ExecutionSurfaceState, type NestedRouteInfo, type ModelAttempt, type TokenUsage } from "../../src/shared/types.ts";
import { createNestedRoute, findNestedRun, projectNestedEvents } from "../../src/runs/shared/nested-events.ts";
import { resolveSubagentRunId } from "../../src/runs/background/run-id-resolver.ts";
import { requestAsyncStop } from "../../src/runs/shared/stop-control.ts";

interface PersistedResult {
	id: string;
	mode: string;
	success: boolean;
	state?: string;
	exitCode?: number;
	results: Array<{
		agent: string;
		output: string;
		success: boolean;
		exitCode?: number | null;
		model?: string;
		attemptedModels?: string[];
		modelAttempts?: Array<{ model?: string; success?: boolean; error?: string }>;
		structuredOutput?: unknown;
		acceptance?: { status?: string; childReport?: unknown; reviewResult?: { status?: string } };
		executionSurface?: { retained?: boolean; handle?: { id?: string; metadata?: Record<string, unknown> } };
	}>;
	outputs?: Record<string, { text?: string; structured?: unknown }>;
}

interface PersistedStatus {
	runId: string;
	state: string;
	stopping?: true;
	totalTokens?: TokenUsage;
	totalCost?: number;
	steps: Array<{
		id: string;
		agent: string;
		status: string;
		task?: string;
		executionSurface?: ExecutionSurfaceState;
		tokens?: TokenUsage;
		modelAttempts?: ModelAttempt[];
		acceptance?: { status?: string };
		attemptedModels?: string[];
	}>;
}

interface TraceEvent {
	type: "launch" | "attempt-start" | "attempt-end" | "close" | "release" | "ready" | "abort";
	runId: string;
	childId: string;
	attemptId?: string;
	cwd?: string;
	task?: string;
	model?: string;
	pid?: number;
	ts: number;
}

interface RunFixture {
	root: string;
	asyncDir: string;
	resultPath: string;
	tracePath: string;
	logPath: string;
	barrierDir?: string;
	child: ChildProcess;
	result(): PersistedResult;
	status(): PersistedStatus;
	trace(): TraceEvent[];
}

const roots: string[] = [];
const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(testDir, "../fixtures/detached-execution-backend");
const fixturePackageJson = path.join(packageRoot, "package.json");
const fixturePi = path.join(packageRoot, "scripted-pi.mjs");
const runner = path.resolve(testDir, "../../src/runs/background/subagent-runner.ts");
const jitiPackageJson = require.resolve("jiti/package.json");
const jitiCli = path.join(path.dirname(jitiPackageJson), "lib/jiti-cli.mjs");
const unixTransport = process.platform === "win32"
	? "external child-host transport uses Unix domain sockets"
	: undefined;

function step(agent: string, task: string, overrides: Partial<RunnerStep & Record<string, unknown>> = {}): RunnerStep {
	return {
		agent,
		task,
		completionGuard: false,
		inheritProjectContext: false,
		inheritSkills: false,
		...overrides,
	} as RunnerStep;
}

function backendConfig() {
	return {
		protocolVersion: 1,
		userPreference: "fixture-detached",
		registrations: [{
			name: "fixture-detached",
			reload: {
				protocolVersion: 1,
				packageJsonUrl: pathToFileURL(fixturePackageJson).href,
				publicSubpath: "./backend",
				factoryExport: "createFixtureExecutionBackend",
			},
		}],
	};
}

function launchRun(
	name: string,
	steps: RunnerStep[],
	options: {
		mode?: string;
		dynamicFanoutMaxItems?: number;
		barrier?: { participants: number; taskPrefix: string };
		nestedRoute?: NestedRouteInfo;
		nestedSelf?: { parentRunId: string; depth: number; path: Array<{ runId: string; childId?: string }> };
		nativeMock?: ReturnType<typeof createMockPi>;
	} = {},
): RunFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-cohort-detached-${name}-`));
	roots.push(root);
	const home = path.join(root, "home");
	const bin = path.join(root, "bin");
	const asyncDir = options.nestedSelf && options.nestedRoute
		? path.join(RUN_STATE_ROOT_DIR, "nested-subagent-runs", options.nestedRoute.rootRunId, name)
		: path.join(root, "async");
	if (options.nestedSelf) roots.push(asyncDir);
	const resultPath = path.join(root, "result.json");
	const tracePath = path.join(root, "trace.jsonl");
	const logPath = path.join(root, "runner.log");
	const barrierDir = options.barrier ? path.join(root, "barrier") : undefined;
	fs.mkdirSync(home);
	fs.mkdirSync(bin);
	fs.mkdirSync(asyncDir, { recursive: true });
	if (barrierDir) fs.mkdirSync(barrierDir);
	fs.writeFileSync(path.join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${fixturePi}" "$@"\n`, { mode: 0o755 });
	const mockPi = options.nativeMock ?? createMockPi();
	if (!options.nativeMock) fs.copyFileSync(fixturePi, mockPi.runtime.piEntryPath);
	const configPath = path.join(asyncDir, "config.json");
	fs.writeFileSync(configPath, JSON.stringify({
		id: name,
		runtime: mockPi.runtime,
		steps,
		resultPath,
		cwd: root,
		placeholder: "{previous}",
		asyncDir,
		sessionDir: path.join(root, "sessions"),
		resultMode: options.mode ?? (steps.length === 1 ? "single" : "chain"),
		dynamicFanoutMaxItems: options.dynamicFanoutMaxItems,
		nestedRoute: options.nestedRoute,
		nestedSelf: options.nestedSelf,
		executionBackends: options.nativeMock ? { ...backendConfig(), userPreference: "native" } : backendConfig(),
	}));
	const log = fs.openSync(logPath, "w");
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: name, runtime: mockPi.runtime, state: "queued" }));
	const child = spawn(process.execPath, [jitiCli, runner, configPath], {
		cwd: root,
		detached: true,
		stdio: ["ignore", log, log],
		env: {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			...(options.nestedRoute ? { PI_CODING_AGENT_DIR: path.dirname(RUN_STATE_ROOT_DIR) } : {}),
			PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
			MOCK_PI_QUEUE_DIR: options.nativeMock?.dir ?? process.env.MOCK_PI_QUEUE_DIR,
			PI_COHORT_FIXTURE_TRACE: tracePath,
			PI_COHORT_FIXTURE_BARRIER_DIR: barrierDir,
			PI_COHORT_FIXTURE_BARRIER_PARTICIPANTS: options.barrier?.participants.toString(),
			PI_COHORT_FIXTURE_BARRIER_TASK_PREFIX: options.barrier?.taskPrefix,
		},
	});
	fs.closeSync(log);
	child.unref();
	return {
		root,
		asyncDir,
		resultPath,
		tracePath,
		logPath,
		barrierDir,
		child,
		result: () => JSON.parse(fs.readFileSync(resultPath, "utf8")) as PersistedResult,
		status: () => JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")) as PersistedStatus,
		trace: () => readTrace(tracePath),
	};
}

function readTrace(tracePath: string): TraceEvent[] {
	if (!fs.existsSync(tracePath)) return [];
	return fs.readFileSync(tracePath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as TraceEvent);
}

async function waitFor(predicate: () => boolean, fixture: RunFixture, label: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			const log = fs.existsSync(fixture.logPath) ? fs.readFileSync(fixture.logPath, "utf8") : "<missing>";
			throw new Error(`Timed out waiting for ${label}. Runner log:\n${log}`);
		}
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}

async function waitForResult(fixture: RunFixture, timeoutMs?: number): Promise<PersistedResult> {
	await waitFor(() => fs.existsSync(fixture.resultPath), fixture, "persisted result", timeoutMs);
	await waitFor(() => fixture.child.exitCode !== null || fixture.child.signalCode !== null, fixture, "runner exit");
	return fixture.result();
}

function assertOwnerLifecycle(trace: TraceEvent[], launches: number, closes: number, releases: number): void {
	assert.equal(trace.filter(event => event.type === "launch").length, launches);
	assert.equal(trace.filter(event => event.type === "close").length, closes);
	assert.equal(trace.filter(event => event.type === "release").length, releases);
}

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("detached external orchestration through serialized runner config", () => {
	test("single and sequential chain runs reload the public backend and persist output artifacts", { skip: unixTransport }, async t => {
		await t.test("single", async () => {
			const fixture = launchRun("single", [step("worker", "SINGLE")]);
			const result = await waitForResult(fixture);
			assert.equal(result.success, true);
			assert.match(result.results[0]?.output ?? "", /reply:SINGLE/);
			assert.equal(fs.readFileSync(path.join(fixture.asyncDir, "output-0.log"), "utf8"), result.results[0]?.output);
			assert.equal(result.results[0]?.executionSurface?.handle?.metadata?.fixture, "detached-package");
			assert.equal(result.results[0].executionSurface.retained, false);
			assert.deepEqual(fixture.status().steps[0].executionSurface, result.results[0].executionSurface);
			assertOwnerLifecycle(fixture.trace(), 1, 1, 1);
			assert.equal(fixture.trace().filter(event => event.type === "attempt-start").length, 1);
		});

		await t.test("sequential chain", async () => {
			const fixture = launchRun("chain", [
				step("first", "CHAIN-FIRST"),
				step("second", "CHAIN-SECOND sees {previous}"),
			], { mode: "chain" });
			const result = await waitForResult(fixture);
			assert.equal(result.success, true);
			assert.equal(result.results.length, 2);
			assert.match(result.results[1]?.output ?? "", /CHAIN-SECOND sees reply:CHAIN-FIRST/);
			assertOwnerLifecycle(fixture.trace(), 2, 2, 2);
			assert.equal(fixture.trace().filter(event => event.type === "attempt-start").length, 2);
		});
	});

	for (const scenario of ["fork", "fresh", "interrupted fork"]) {
		test(`saved ${scenario} usage counts only the child's turn and compaction`, { skip: unixTransport }, async () => {
			const interrupted = scenario === "interrupted fork";
			let sessionFile: string | undefined;
			if (scenario !== "fresh") {
				const directory = fs.mkdtempSync(path.join(os.tmpdir(), "detached-fork-"));
				roots.push(directory);
				sessionFile = forkWithParentEdit(directory, true).sessionFile;
			}
			const fixture = launchRun("priced", [step("worker", interrupted ? "PRICED-TURN-NO-RESULT" : "PRICED-TURN", { sessionFile })]);
			if (interrupted) {
				await waitFor(() => fixture.trace().some(event => event.type === "ready"), fixture, "paid turn");
				requestAsyncStop(fixture.asyncDir, fixture.status().runId);
			}
			const result = await waitForResult(fixture, interrupted ? 75_000 : undefined);
			assert.equal(result.state, interrupted ? "paused" : "complete");
			const status = fixture.status();
			assert.deepEqual(status.steps[0].modelAttempts?.map(attempt => attempt.usage), [
				{ input: 9, output: 4, cacheRead: 2, cacheWrite: 3, cost: 0.75, turns: 1 },
			]);
			const tokens = { input: 9, output: 4, total: 13 };
			assert.deepEqual(status.steps[0].tokens, tokens);
			assert.deepEqual(status.totalTokens, tokens);
			assert.equal(status.totalCost, 0.75);
		});
	}

	test("static parallel honors each leaf cwd when selecting native and external backends", { skip: unixTransport }, async () => {
		const cwdRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cohort-detached-leaf-settings-"));
		roots.push(cwdRoot);
		const leftCwd = path.join(cwdRoot, "left");
		const rightCwd = path.join(cwdRoot, "right");
		for (const [cwd, executionBackend] of [[leftCwd, "native"], [rightCwd, "fixture-detached"]]) {
			fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".pi/settings.json"),
				JSON.stringify({ subagents: { executionBackend } }),
			);
		}
		const fixture = launchRun("static-parallel", [{
			parallel: [
				step("left", "PARALLEL left", { cwd: leftCwd }),
				step("right", "PARALLEL right", { cwd: rightCwd }),
			],
			concurrency: 2,
		}], { mode: "chain" });
		const result = await waitForResult(fixture);
		assert.equal(result.success, true);
		assert.equal(result.results.length, 2);
		assert.match(result.results[0]?.output ?? "", /reply:PARALLEL left/);
		assert.match(result.results[1]?.output ?? "", /reply:PARALLEL right/);
		const { steps } = fixture.status();
		assert.equal("executionSurface" in steps[0], false);
		assert.equal(result.results[1].executionSurface?.retained, false);
		assert.deepEqual(steps[1].executionSurface, result.results[1].executionSurface);
		const trace = fixture.trace();
		assertOwnerLifecycle(trace, 1, 1, 1);
		const externalStart = trace.find(event => event.type === "attempt-start");
		assert.equal(externalStart?.cwd, fs.realpathSync(rightCwd));
		for (const entry of result.results) assert.ok(fs.existsSync(path.join(fixture.asyncDir, `output-${result.results.indexOf(entry)}.log`)));
	});

	test("dynamic parallel materializes leaves through independent backend owners", { skip: unixTransport }, async () => {
		const producerSchema = { type: "object", properties: { items: { type: "array" } }, required: ["items"] };
		const reviewSchema = { type: "object", properties: { reviewed: { type: "string" } }, required: ["reviewed"] };
		const fixture = launchRun("dynamic-parallel", [
			step("producer", "DYNAMIC-PRODUCER", {
				outputName: "targets",
				structured: true,
				structuredOutputSchema: producerSchema,
				structuredOutput: {
					schema: producerSchema,
					schemaPath: path.join(os.tmpdir(), `dynamic-schema-${process.pid}.json`),
					outputPath: path.join(os.tmpdir(), `dynamic-output-${process.pid}.json`),
				},
			}),
			{
				expand: { from: { output: "targets", path: "/items" }, item: "target", key: "/path", maxItems: 2 },
				parallel: step("reviewer", "DYNAMIC-REVIEW {target.path}", { structuredOutputSchema: reviewSchema }) as Extract<RunnerStep, { agent: string }>,
				collect: { as: "reviews" },
				concurrency: 2,
			},
		], {
			mode: "chain",
			dynamicFanoutMaxItems: 2,
			barrier: { participants: 3, taskPrefix: "DYNAMIC-REVIEW " },
		});
		fs.writeFileSync(path.join(os.tmpdir(), `dynamic-schema-${process.pid}.json`), JSON.stringify(producerSchema));
		await waitFor(() => fs.readdirSync(fixture.barrierDir!).length === 2, fixture, "both reviewers at the barrier");
		const liveReviews = fixture.status().steps.slice(1);
		fs.writeFileSync(path.join(fixture.barrierDir!, "observer.ready"), "");
		const result = await waitForResult(fixture);
		assert.equal(result.success, true);
		assert.equal(result.results.length, 3);
		assert.deepEqual(liveReviews.map(step => step.executionSurface), result.results.slice(1).map(child => ({ handle: child.executionSurface!.handle })));
		assert.deepEqual(fixture.status().steps.slice(1).map(step => step.executionSurface), liveReviews.map(step => ({ ...step.executionSurface, retained: false })));
		// The runner serializes each leaf with the fuller DynamicLeafResult shape.
		const reviews = result.outputs?.reviews?.structured as Array<Record<string, unknown>>;
		assert.deepEqual(reviews?.map(r => ({ item: r["item"], key: r["key"], structured: r["structured"] })), [
			{ item: { path: "src/a.ts" }, key: "src/a.ts", structured: { reviewed: "src/a.ts" } },
			{ item: { path: "src/b.ts" }, key: "src/b.ts", structured: { reviewed: "src/b.ts" } },
		]);
		const trace = fixture.trace();
		assertOwnerLifecycle(trace, 3, 3, 3);
		assert.equal(trace.filter(event => event.type === "attempt-start").length, 3);
		const reviewStartIndexes = trace
			.map((event, index) => ({ event, index }))
			.filter(({ event }) => event.type === "attempt-start" && event.task?.startsWith("DYNAMIC-REVIEW "))
			.map(({ index }) => index);
		const firstReviewEndIndex = trace.findIndex(event => event.type === "attempt-end" && event.task?.startsWith("DYNAMIC-REVIEW "));
		assert.equal(reviewStartIndexes.length, 2);
		assert.ok(firstReviewEndIndex >= 0);
		assert.ok(
			reviewStartIndexes.every(index => index < firstReviewEndIndex),
			"barrier must record both dynamic leaf starts before either leaf ends",
		);
		for (const file of [`dynamic-schema-${process.pid}.json`, `dynamic-output-${process.pid}.json`]) {
			fs.rmSync(path.join(os.tmpdir(), file), { force: true });
		}
	});

	test("same-owner model fallback launches once, records distinct attempts, and finishes once", { skip: unixTransport }, async () => {
		const fixture = launchRun("fallback", [step("worker", "FALLBACK", {
			model: "bad/model",
			modelCandidates: ["bad/model", "good/model"],
		})]);
		const result = await waitForResult(fixture);
		assert.equal(result.success, true);
		assert.equal(result.results[0]?.model, "good/model");
		assert.deepEqual(result.results[0]?.attemptedModels, ["bad/model", "good/model"]);
		assert.equal(result.results[0]?.modelAttempts?.length, 2);
		const trace = fixture.trace();
		assertOwnerLifecycle(trace, 1, 1, 1);
		assert.deepEqual(trace.filter(event => event.type === "attempt-start").map(event => event.model), ["bad/model", "good/model"]);
		assert.equal(new Set(trace.filter(event => event.type === "attempt-start").map(event => event.attemptId)).size, 2);
	});

	for (const trigger of ["child", "whole", "SIGTERM", "crash"] as const) {
		test(`${trigger} preserves the stop boundary across detached native and external descendants`, { skip: unixTransport }, async () => {
			const name = `subtree-${trigger}-${Date.now()}`;
			const route = createNestedRoute(name);
			const fixtures: RunFixture[] = [];
			const native = createMockPi();
			native.onCall({ steps: [{ delay: 60_000 }] });
			const request = (fixture: RunFixture, targetId: string) => {
				fs.writeFileSync(path.join(fixture.asyncDir, `interrupt-request-${targetId}.json`), JSON.stringify({ targetId }));
				process.kill(fixture.child.pid!, "SIGUSR2");
			};
			try {
				const parent = launchRun(name, [{ parallel: [
					step("worker", "WAIT-FOR-INTERRUPT"),
					step("worker", "WAIT-FOR-INTERRUPT"),
					...(trigger === "child" ? [] : [step("worker", "MUST-NOT-START")]),
				], concurrency: 2 }], { nestedRoute: route });
				fixtures.push(parent);
				await waitFor(() => parent.trace().filter(event => event.type === "attempt-start").length === 2, parent, "parent children");
				const liveSteps = parent.status().steps;
				const targetId = liveSteps[0].id;
				const nestedSelf = { parentRunId: name, depth: 1, path: [{ runId: name, childId: targetId }] };
				const external = launchRun(`${name}-external`, [step("worker", "WAIT-FOR-INTERRUPT")], { nestedRoute: route, nestedSelf });
				const nativeRun = launchRun(`${name}-native`, [step("worker", "Native descendant", { executionBackend: "native" })], { nestedRoute: route, nestedSelf, nativeMock: native });
				fixtures.push(external, nativeRun);
				await waitFor(() => external.trace().some(event => event.type === "attempt-start"), external, "external descendant start");
				await waitFor(() => native.callCount() === 1, nativeRun, "native descendant start");
				assert.equal("executionSurface" in nativeRun.status().steps[0], false);
				await waitFor(() => projectNestedEvents(route).children.filter(child => child.id === `${name}-external` || child.id === `${name}-native`).length === 2,
					parent, "published detached descendants");
				if (trigger === "crash") {
					process.kill(-parent.child.pid!, "SIGKILL");
					await new Promise(resolve => setTimeout(resolve, 200));
					assert.equal(fs.existsSync(external.resultPath), false);
					assert.equal(fs.existsSync(nativeRun.resultPath), false);
					request(external, `${name}-external`);
					request(nativeRun, `${name}-native`);
				} else if (trigger === "SIGTERM") process.kill(parent.child.pid!, "SIGTERM");
				else request(parent, trigger === "whole" ? name : targetId);
				assert.equal((await waitForResult(external)).state, "paused");
				assert.equal((await waitForResult(nativeRun)).state, "paused");
				if (trigger === "child") {
					assert.equal(parent.status().steps[1].status, "running");
					assert.equal(fs.existsSync(parent.resultPath), false);
					request(parent, parent.status().steps[1].id);
				}
				if (trigger !== "crash") {
					assert.equal((await waitForResult(parent)).state, "paused");
					assert.equal(parent.trace().filter(event => event.type === "attempt-start").length, 2);
					if (trigger !== "child") assert.equal(parent.status().steps[2].status, "pending");
					const late = launchRun(`${name}-late`, [step("worker", "Must not start")], { nestedRoute: route, nestedSelf, nativeMock: native });
					fixtures.push(late);
					assert.equal((await waitForResult(late)).state, "paused");
					assert.equal(native.callCount(), 1, "late descendants must not spawn");
				}
				assert.deepEqual(liveSteps.slice(0, 2).map(step => step.executionSurface?.handle.surface.id), [`${name}--worker-0`, `${name}--worker-1`]);
			} finally {
				for (const fixture of fixtures) {
					if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
						try { process.kill(-fixture.child.pid!, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
					}
				}
			}
		});
	}

	test("root resolves a live child below five ancestors and seventeen siblings and stops only its subtree", { skip: unixTransport }, async () => {
		const rootId = `deep-stop-${Date.now()}`;
		const route = createNestedRoute(rootId);
		const fixtures: RunFixture[] = [];
		const native = createMockPi();
		native.onCall({ steps: [{ delay: 60_000 }] });
		let ancestry: Array<{ runId: string; childId: string }> = [];
		try {
			for (let depth = 1; depth <= 5; depth++) {
				const name = `${rootId}-ancestor-${depth}`;
				const ancestor = launchRun(name, [step("worker", "WAIT-FOR-INTERRUPT")], {
					nestedRoute: route,
					nestedSelf: { parentRunId: ancestry.at(-1)?.runId ?? rootId, depth, path: ancestry },
				});
				fixtures.push(ancestor);
				await waitFor(() => ancestor.trace().some(event => event.type === "attempt-start")
					&& findNestedRun(projectNestedEvents(route).children, name)?.steps?.[0]?.status === "running",
					ancestor, `ancestor ${depth} live publication`);
				ancestry = [...ancestry, { runId: name, childId: ancestor.status().steps[0].id }];
			}
			const name = `${rootId}-fanout`;
			const parent = launchRun(name, [{ parallel: Array.from({ length: 18 }, () => step("worker", "WAIT-FOR-INTERRUPT")), concurrency: 18 }], {
				nestedRoute: route, nestedSelf: { parentRunId: ancestry.at(-1)!.runId, depth: 6, path: ancestry },
			});
			fixtures.push(parent);
			await waitFor(() => parent.trace().filter(event => event.type === "attempt-start").length === 18
				&& findNestedRun(projectNestedEvents(route).children, name)?.steps?.filter(child => child.status === "running").length === 18,
				parent, "all eighteen live children", 30_000);
			const alive = (pid: number) => {
				try { process.kill(pid, 0); return true; }
				catch (error) { if (error.code === "ESRCH") return false; throw error; }
			};
			const childPids = parent.status().steps.map((child, index) => parent.trace().find(event => event.type === "launch" && event.childId === `${child.agent}-${index}`)!.pid!);
			assert.ok(childPids.every(alive), "all eighteen child hosts are live before the stop");
			const targetId = parent.status().steps[17].id;
			const nestedSelf = { parentRunId: name, depth: 7, path: [...ancestry, { runId: name, childId: targetId }] };
			const external = launchRun(`${rootId}-external`, [step("worker", "WAIT-FOR-INTERRUPT")], { nestedRoute: route, nestedSelf });
			const nativeRun = launchRun(`${rootId}-native`, [step("worker", "Native descendant", { executionBackend: "native" })], { nestedRoute: route, nestedSelf, nativeMock: native });
			fixtures.push(external, nativeRun);
			await waitFor(() => external.trace().some(event => event.type === "attempt-start") && native.callCount() === 1
				&& [external, nativeRun].every(fixture => findNestedRun(projectNestedEvents(route).children, fixture.status().runId)?.state === "running"),
				external, "both detached descendants live");
			const resolved = resolveSubagentRunId(targetId.slice(0, 6), { target: "interrupt", asyncDirRoot: [], nested: { routes: [route] } });
			assert.equal(resolved?.id, targetId);
			assert.equal(resolved?.kind, "child");
			assert.equal(resolved?.owner.kind, "async", "root discovers the live owner from the authorized nested registry");
			if (resolved?.owner.kind !== "async") assert.fail("expected background owner");
			assert.equal(resolved.owner.location.asyncDir, parent.asyncDir);
			requestAsyncStop(resolved.owner.location.asyncDir, resolved.id);
			assert.equal((await waitForResult(external)).state, "paused");
			assert.equal((await waitForResult(nativeRun)).state, "paused");
			await waitFor(() => !alive(childPids[17]) && !alive(-nativeRun.child.pid!) && !alive(-external.child.pid!),
				parent, "target and detached process groups exited");
			assert.ok(childPids.slice(0, 17).every(alive), "the seventeen unrelated child processes survive");
			await waitFor(() => parent.status().steps[17].status === "paused", parent, "target child stopped");
			assert.equal(parent.status().stopping, undefined, "an individual child stop does not stop its owner run");
			assert.equal(external.status().stopping, true);
			assert.equal(nativeRun.status().stopping, true);
			assert.equal(parent.status().steps.slice(0, 17).filter(child => child.status === "running").length, 17);
			assert.equal(fs.existsSync(parent.resultPath), false);
			assert.ok(fixtures.slice(0, 5).every(ancestor => ancestor.status().steps[0].status === "running"));
			const late = launchRun(`${rootId}-late`, [step("worker", "Must not start")], { nestedRoute: route, nestedSelf, nativeMock: native });
			fixtures.push(late);
			assert.equal((await waitForResult(late)).state, "paused");
			assert.equal(native.callCount(), 1, "closed admission refuses a late native launch");
			requestAsyncStop(parent.asyncDir, name);
			assert.equal((await waitForResult(parent)).state, "paused");
			for (const ancestor of fixtures.slice(0, 5).reverse()) {
				requestAsyncStop(ancestor.asyncDir, ancestor.status().runId);
				assert.equal((await waitForResult(ancestor)).state, "paused");
			}
		} finally {
			for (const fixture of fixtures) if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
				try { process.kill(-fixture.child.pid!, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
			}
		}
	});

	test("native policy termination sweeps a detached descendant before cleanup succeeds", { skip: unixTransport }, async () => {
		const name = `policy-subtree-${Date.now()}`;
		const route = createNestedRoute(name);
		const native = createMockPi();
		native.onCall({ delay: 1_500, output: "Done", keepAliveAfterFinalMessageMs: 60_000 });
		const parent = launchRun(name, [step("worker", "Policy parent")], {
			nestedRoute: route, nativeMock: native,
		});
		let descendant: RunFixture | undefined;
		try {
			await waitFor(() => native.callCount() === 1, parent, "native parent start");
			descendant = launchRun(`${name}-external`, [step("worker", "WAIT-FOR-INTERRUPT")], {
				nestedRoute: route,
				nestedSelf: { parentRunId: name, depth: 1, path: [{ runId: name, childId: parent.status().steps[0].id }] },
			});
			await waitFor(() => descendant!.trace().some(event => event.type === "attempt-start"), descendant, "external descendant start");
			assert.equal((await waitForResult(descendant)).state, "paused");
			assert.equal((await waitForResult(parent)).success, true);
		} finally {
			for (const fixture of [parent, descendant]) if (fixture?.child.exitCode === null && fixture.child.signalCode === null) {
				try { process.kill(-fixture.child.pid!, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
			}
		}
	});

	test("interrupt retains the surface and persists interrupted result and status", { skip: unixTransport }, async () => {
		const fixture = launchRun("interrupt", [step("worker", "WAIT-FOR-INTERRUPT")]);
		await waitFor(() => fixture.trace().some(event => event.type === "ready"), fixture, "scripted Pi ready marker");
		await new Promise(resolve => setTimeout(resolve, 100));
		const liveStatus = fixture.status();
		const targetId = liveStatus.runId;
		fs.writeFileSync(path.join(fixture.asyncDir, `interrupt-request-${targetId}.json`), JSON.stringify({ targetId, requestedAt: Date.now() }));
		process.kill(fixture.child.pid!, "SIGUSR2");
		const result = await waitForResult(fixture);
		assert.equal(result.success, false);
		assert.equal(result.state, "paused");
		assert.equal(result.results[0]?.executionSurface?.retained, true);
		assert.equal(result.results[0]?.executionSurface?.handle?.metadata?.fixture, "detached-package");
		assert.equal(liveStatus.steps[0].status, "running");
		assert.equal(liveStatus.steps[0].task, "WAIT-FOR-INTERRUPT");
		assert.deepEqual(liveStatus.steps[0].executionSurface, { handle: result.results[0].executionSurface.handle });
		assert.equal(fixture.status().state, "paused");
		assertOwnerLifecycle(fixture.trace(), 1, 0, 1);
		assert.equal(fixture.trace().filter(event => event.type === "abort").length, 1);
	});

	test("acceptance rejection retains surface metadata in result and rejection in status", { skip: unixTransport }, async () => {
		const fixture = launchRun("acceptance-rejection", [step("worker", "ACCEPTANCE-REJECT", {
			effectiveAcceptance: {
				level: "reviewed",
				explicit: true,
				inferredReason: [],
				criteria: [{ id: "criterion-1", must: "Implement the requested change", evidence: ["changed-files"], severity: "required" }],
				evidence: ["changed-files"],
				verify: [],
				review: false,
				stopRules: [],
			},
		})]);
		const result = await waitForResult(fixture);
		assert.equal(result.success, false);
		assert.equal(result.results[0]?.acceptance?.status, "rejected");
		assert.ok(result.results[0]?.acceptance?.childReport);
		assert.equal(result.results[0]?.acceptance?.reviewResult?.status, "needs-parent-decision");
		assert.equal(result.results[0]?.executionSurface?.retained, true);
		assert.equal(result.results[0]?.executionSurface?.handle?.metadata?.fixture, "detached-package");
		assert.deepEqual(fixture.status().steps[0].executionSurface, result.results[0].executionSurface);
		assert.equal(fixture.status().steps[0]?.acceptance?.status, "rejected");
		assert.equal(fixture.status().steps[0].task, "ACCEPTANCE-REJECT");
		assertOwnerLifecycle(fixture.trace(), 1, 0, 1);
	});
});
