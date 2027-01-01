import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, describe, it } from "node:test";
import * as fs from "node:fs";
import type { Server, Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ChildHostLeaseError, createChildHostController } from "../../src/execution-backend/child-host-controller.ts";
import { createMockPi } from "../support/mock-pi.ts";
import { getPiSpawnCommand, PiRuntimeLaunchError } from "../../src/runs/shared/pi-spawn.ts";
import { PI_COHORT_CHILD_HOST_CONFIG } from "../../src/execution-backend/child-host-runtime.ts";
import { CHILD_HOST_PROTOCOL_VERSION, decodeChildHostFrames, encodeChildHostMessage } from "../../src/execution-backend/child-host-protocol.ts";
import type { ExecutionBackend, ExecutionBackendEvent, ExecutionSurfaceRequest } from "../../src/execution-backend/types.ts";
import { createConformanceBackend, type ConformanceLease } from "../../src/execution-backend/testkit.ts";

const backend: ExecutionBackend = {
	name: "test", protocolVersion: 1,
	async detect() { return { available: true, version: "1", capabilities: [] }; },
	async launch() { throw new Error("launch must not run"); },
	async reattach() { return { status: "gone" }; },
	async close() {},
};

const fixture = createMockPi();
fixture.install();
after(() => fixture.uninstall());
const runtime = fixture.runtime;
const testDependencies = { platform: "darwin" as const };

class FakeSocket extends EventEmitter {
	destroys = 0;
	write(_data: string, callback?: (error?: Error | null) => void): boolean { callback?.(); return true; }
	end(): this { this.emit("close", false); return this; }
	destroy(): this { this.destroys++; this.emit("close", false); return this; }
}

class FakeServer extends EventEmitter {
	lastSocket?: FakeSocket;
	private connectionListener: ((socket: Socket) => void) | undefined;

	setConnectionListener(listener: (socket: Socket) => void): void { this.connectionListener = listener; }
	listen(socketPath: string, callback?: () => void): this { fs.writeFileSync(socketPath, ""); callback?.(); return this; }
	close(callback?: (error?: Error) => void): this { callback?.(); return this; }
	connect(): FakeSocket {
		assert.ok(this.connectionListener, "fake server must receive the connection listener");
		const socket = new FakeSocket();
		this.lastSocket = socket;
		this.connectionListener(socket as Socket);
		return socket;
	}
}

function fakeHostDependencies(): { server: FakeServer; dependencies: typeof testDependencies & { createServer: typeof import("node:net").createServer } } {
	const server = new FakeServer();
	return {
		server,
		dependencies: {
			...testDependencies,
			createServer: ((listener: (socket: Socket) => void) => {
				server.setConnectionListener(listener);
				return server as Server;
			}) as typeof import("node:net").createServer,
		},
	};
}

function connectFakeHost(server: FakeServer): FakeSocket {
	const socket = server.connect();
	socket.emit("data", encodeChildHostMessage({
		protocolVersion: CHILD_HOST_PROTOCOL_VERSION,
		kind: "host_ready",
		runId: "run",
		childId: "child",
	}));
	return socket;
}

function failingFileSystem(method: "chmodSync" | "openSync" | "writeFileSync"): { fileSystem: typeof fs; directory: string } {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "child-host-fs-failure-"));
	fs.rmdirSync(directory);
	const fileSystem = { ...fs } as typeof fs;
	fileSystem.mkdtempSync = () => { fs.mkdirSync(directory); return directory; };
	fileSystem[method] = (() => { throw new Error(`injected ${method} failure`); }) as never;
	return { fileSystem, directory };
}

describe("execution child host controller setup", () => {
	it("boots with the selected root and Node, and rejects its missing jiti before launch", async () => {
		const mock = createMockPi();
		mock.install();
		const aborter = new AbortController();
		const { server, dependencies } = fakeHostDependencies();
		let launches = 0;
		try {
			const selectedBackend: ExecutionBackend = { ...backend, async launch(request) {
				launches++;
				assert.equal(request.command, mock.runtime.nodeExecPath);
				assert.equal(request.args[0], fs.realpathSync(path.join(mock.runtime.piPackageRoot, "node_modules/jiti/lib/jiti-cli.mjs")));
				return { handle: { protocolVersion: 1, backend: "test", surface: { kind: "test", id: "1" }, display: { label: "test", hint: "test" }, data: null }, events: { async *[Symbol.asyncIterator]() {} }, async reconcile() { return []; }, async release() {} };
			} };
			const options = { backend: selectedBackend, runtime: mock.runtime, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal };
			const controller = await createChildHostController(options, dependencies);
			connectFakeHost(server);
			await controller.ready;
			controller.dispose();
			aborter.abort();
			let jitiChecks = 0;
			await assert.rejects(createChildHostController({ ...options, signal: new AbortController().signal }, {
				...dependencies,
				ensureJiti: root => { jitiChecks++; assert.equal(root, mock.runtime.piPackageRoot); return undefined; },
			}), error => {
				assert.ok(error instanceof PiRuntimeLaunchError);
				assert.match(error.message, /^jiti for selected Pi installation /);
				assert.ok(error.message.includes(mock.runtime.piPackageRoot));
				return true;
			});
			assert.equal(jitiChecks, 1);
			assert.equal(launches, 1);
		} finally { aborter.abort(); mock.uninstall(); }
	});
	for (const field of ["nodeExecPath", "piEntryPath", "execPath"] as const) it(`rejects a missing ${field} before backend launch and removes private setup`, async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "child-host-missing-"));
		fs.rmdirSync(directory);
		const fileSystem = { ...fs, mkdtempSync: () => { fs.mkdirSync(directory); return directory; } } as typeof fs;
		const missing = path.join(directory, field);
		const selected = field === "execPath" ? { kind: "bun-binary" as const, execPath: missing } : { ...runtime, [field]: missing };
		let launches = 0;
		const selectedBackend = { ...backend, async launch() { launches++; throw new Error("unexpected backend launch"); } };
		const { dependencies } = fakeHostDependencies();
		await assert.rejects(createChildHostController(
			{ runtime: selected, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal },
			{ ...dependencies, fs: fileSystem, ensureJiti: () => assert.fail("unexpected jiti lookup") },
		), error => error instanceof PiRuntimeLaunchError && error.message.includes(missing));
		assert.equal(launches, 0);
		assert.equal(fs.existsSync(directory), false);
	});
	it("rejects win32 platform", async () => {
		await assert.rejects(
			createChildHostController({ runtime, backend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: AbortSignal.timeout(1_000) }, { platform: "win32" }),
			/unsupported on win32/,
		);
	});

	it("does not create a directory or launch when already aborted", async () => {
		const aborter = new AbortController(); aborter.abort();
		await assert.rejects(
			createChildHostController({ runtime, backend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal }, testDependencies),
			/launch aborted/,
		);
	});

	for (const method of ["chmodSync", "openSync", "writeFileSync"] as const) {
		it(`removes private setup artifacts when ${method} fails`, async () => {
			const { fileSystem, directory } = failingFileSystem(method);
			await assert.rejects(
				createChildHostController({ runtime, backend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: AbortSignal.timeout(1_000) }, { fs: fileSystem, ...testDependencies }),
				new RegExp(`injected ${method} failure`),
			);
			assert.equal(fs.existsSync(directory), false);
		});
	}
});

describe("execution child host controller attempts", () => {
	for (const operation of ["shutdown", "startAttempt"] as const) {
		for (const state of ["write-after-FIN", "writableEnded", "destroyed"] as const) {
			it(`rejects ${operation} on ${state} without an uncaught socket error`, { timeout: 1_000 }, async () => {
				const { server, dependencies } = fakeHostDependencies();
				const controller = await createChildHostController(
					{ runtime, backend: { ...backend, async launch() { return emptyLease(); } }, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal },
					{ childHostCommand: () => ({ command: "echo", args: [] }), ...dependencies },
				);
				try {
					const socket = connectFakeHost(server);
					await controller.ready;
					let writes = 0;
					if (state !== "write-after-FIN") Object.assign(socket, { [state]: true });
					socket.write = () => {
						writes++;
						setImmediate(() => socket.emit("error", Object.assign(new Error("This socket has been ended by the other party"), { code: "EPIPE" })));
						return false;
					};
					await assert.rejects(operation === "shutdown" ? controller.shutdown() : controller.startAttempt({ attemptId: "attempt", command: "echo", args: [], cwd: os.tmpdir(), environment: {} }), {
						message: /child host disconnected/,
						name: operation === "startAttempt" && state !== "write-after-FIN" ? "ChildHostAttemptDispatchError" : "Error",
					});
					assert.equal(writes, state === "write-after-FIN" ? 1 : 0);
					await assert.rejects(controller.shutdown(), /child host disconnected/);
				} finally { controller.dispose(); }
			});
		}
	}

	for (const failure of ["encoding", "synchronous write"] as const) {
		it(`leaves the attempt available after a pre-dispatch ${failure} failure`, { timeout: 1_000 }, async () => {
			const { server, dependencies } = fakeHostDependencies();
			const controller = await createChildHostController(
				{ runtime, backend: { ...backend, async launch() { return emptyLease(); } }, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal },
				{ childHostCommand: () => ({ command: "echo", args: [] }), ...dependencies },
			);
			try {
				const socket = connectFakeHost(server);
				await controller.ready;
				const attempt = { attemptId: "attempt", command: "echo", args: [], cwd: os.tmpdir(), environment: {} };
				const invalid = { ...attempt, get environment(): Record<string, string> { throw new Error("encoding failed"); } };
				const write = socket.write;
				socket.write = () => { throw new Error("synchronous write failed"); };
				await assert.rejects(controller.startAttempt(failure === "encoding" ? invalid : attempt), {
					name: "ChildHostAttemptDispatchError", message: `${failure} failed`,
				});
				socket.write = write;
				const pending = controller.startAttempt(attempt);
				const correlation = { protocolVersion: CHILD_HOST_PROTOCOL_VERSION, runId: "run", childId: "child", attemptId: attempt.attemptId };
				socket.emit("data", encodeChildHostMessage({ ...correlation, kind: "attempt_started" }));
				socket.emit("data", encodeChildHostMessage({ ...correlation, kind: "attempt_exited", status: 0, signal: null }));
				assert.deepEqual(await pending, { status: 0, signal: null });
			} finally { controller.dispose(); }
		});
	}

	const binary = { kind: "bun-binary", execPath: path.join(fixture.dir, "pi-bin") } as const;
	for (const selectedRuntime of [runtime, binary]) it(`maps a host spawn-error frame to the selected ${selectedRuntime.kind} runtime and permits cleanup`, {
		timeout: 5_000, skip: selectedRuntime.kind === "bun-binary" && process.platform === "win32",
	}, async () => {
		const aborter = new AbortController();
		const { server, dependencies } = fakeHostDependencies();
		let launches = 0;
		let releases = 0;
		let directory = "";
		const compiled = selectedRuntime.kind === "bun-binary";
		if (compiled) fs.writeFileSync(selectedRuntime.execPath, '#!/bin/sh\n[ "$BUN_BE_BUN:$1:$2" = "1:-b:--no-env-file" ] && [ -f "$3" ] && printf pi-cohort-bun:1.4.3\n', { mode: 0o755 });
		const selectedBackend: ExecutionBackend = { ...backend, async launch(request) {
			launches++;
			if (compiled) {
				assert.equal(request.command, selectedRuntime.execPath);
				assert.equal(request.args.length, 1);
				assert.equal(path.basename(request.args[0]), "child-host-runtime.ts");
				assert.equal(request.environment.BUN_BE_BUN, "1");
			}
			directory = path.dirname(request.environment[PI_COHORT_CHILD_HOST_CONFIG]);
			return { ...emptyLease(), async release() { releases++; } };
		} };
		try {
			const controller = await createChildHostController(
				{ runtime: selectedRuntime, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal },
				{ ...dependencies, ensureJiti: compiled ? () => assert.fail("unexpected jiti lookup") : undefined },
			);
			const socket = connectFakeHost(server);
			await controller.ready;
			const sent: string[] = [];
			socket.write = (data, callback) => { sent.push(data); callback?.(); return true; };
			const { command, args } = getPiSpawnCommand([], selectedRuntime);
			const attempt = { attemptId: "attempt", command, args, cwd: os.tmpdir(), environment: {} };
			const pending = controller.startAttempt(attempt);
			const rejected = assert.rejects(pending, error => {
				assert.ok(error instanceof PiRuntimeLaunchError);
				assert.match(error.message, /spawn error/);
				assert.ok(error.message.includes(compiled ? `compiled Pi executable ${command}` : `${command} ${args[0]}`));
				return true;
			});
			socket.emit("data", encodeChildHostMessage({ protocolVersion: CHILD_HOST_PROTOCOL_VERSION, kind: "attempt_spawn_error", runId: "run", childId: "child", attemptId: attempt.attemptId }));
			await rejected;
			assert.deepEqual(decodeChildHostFrames(sent.join("")).messages, [{ protocolVersion: CHILD_HOST_PROTOCOL_VERSION, kind: "start_attempt", runId: "run", childId: "child", ...attempt }]);
			await assert.rejects(controller.startAttempt(attempt), /attemptId has already been used/);
			assert.equal(fs.existsSync(directory), true);
			const shutdown = controller.shutdown();
			assert.equal(decodeChildHostFrames(sent[1]).messages[0].kind, "shutdown_host");
			socket.emit("data", encodeChildHostMessage({ protocolVersion: CHILD_HOST_PROTOCOL_VERSION, kind: "shutdown_ack", runId: "run", childId: "child" }));
			await shutdown;
			await Promise.all([controller.releaseObserver(), controller.releaseObserver()]);
			assert.equal(launches, 1);
			assert.equal(releases, 1);
			assert.equal(sent.length, 2);
			controller.dispose();
			assert.equal(fs.existsSync(directory), false);
		} finally {
			aborter.abort();
		}
	});
});

describe("execution child host controller releaseObserver", () => {
	it("concurrent releaseObserver calls share the same release operation", async () => {
		const aborter = new AbortController();
		let releaseCallCount = 0;
		const releasingBackend: ExecutionBackend = {
			name: "test", protocolVersion: 1,
			async detect() { return { available: true, version: "1", capabilities: [] }; },
			async launch() {
				return {
					...emptyLease(),
					async release() { releaseCallCount++; },
				};
			},
			async reattach() { return { status: "gone" }; },
			async close() {},
		};

		try {
			const { server, dependencies } = fakeHostDependencies();
			const controller = await createChildHostController(
				{ runtime, backend: releasingBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal },
				{ childHostCommand: () => ({ command: "echo", args: [] }), ...dependencies },
			);
			connectFakeHost(server);
			await controller.ready;

			// Start two concurrent releaseObserver calls
			const release1 = controller.releaseObserver();
			const release2 = controller.releaseObserver();

			await Promise.all([release1, release2]);
			controller.dispose();

			// Should have called release exactly once, not twice
			assert.equal(releaseCallCount, 1, "release() should be called exactly once for concurrent calls");
		} finally {
			aborter.abort();
		}
	});

	it("releaseObserver retries after a failed release", async () => {
		const aborter = new AbortController();
		let releaseAttempt = 0;
		const failingThenSucceedingBackend: ExecutionBackend = {
			name: "test", protocolVersion: 1,
			async detect() { return { available: true, version: "1", capabilities: [] }; },
			async launch() {
				return {
					...emptyLease(),
					async release() {
						releaseAttempt++;
						if (releaseAttempt === 1) throw new Error("first release failed");
					},
				};
			},
			async reattach() { return { status: "gone" }; },
			async close() {},
		};

		try {
			const { server, dependencies } = fakeHostDependencies();
			const controller = await createChildHostController(
				{ runtime, backend: failingThenSucceedingBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal },
				{ childHostCommand: () => ({ command: "echo", args: [] }), ...dependencies },
			);
			connectFakeHost(server);
			await controller.ready;

			// First call should reject
			await assert.rejects(
				controller.releaseObserver(),
				/first release failed/,
			);

			// Second call should retry, not silently succeed
			await controller.releaseObserver();

			controller.dispose();
			assert.equal(releaseAttempt, 2, "release() should have been called twice (initial attempt + retry)");
		} finally {
			aborter.abort();
		}
	});
});


describe("execution child host lifetime", () => {
	const tick = () => new Promise(resolve => setImmediate(resolve));

	for (const [event, message] of [
		[{ type: "exited", status: 1, signal: null }, "External host exited before becoming ready"],
		[{ type: "surface_closed", requested: false }, "External surface closed before host became ready"],
		[{ type: "backend_disconnected", surface: { kind: "other", id: "other" }, reason: "private detail" }, "External backend disconnected before host became ready"],
	] as const) it(`rejects readiness immediately on ${event.type} before host_ready`, async () => {
		const { server, dependencies } = fakeHostDependencies();
		const controller = await createChildHostController({ runtime, backend: createConformanceBackend(), runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal }, dependencies);
		const lease = controller.lease as ConformanceLease;
		try {
			const socket = server.connect();
			let exited = false;
			void controller.hostExit.then(() => { exited = true; });
			if (event.type !== "backend_disconnected") {
				lease.push({ ...event, surface: { ...lease.handle.surface, kind: "other" } });
				lease.push({ ...event, surface: { ...lease.handle.surface, id: "other" } });
				await Promise.race([controller.ready, tick()]);
				assert.equal(exited, false);
			}
			lease.push(event);
			await assert.rejects(Promise.race([controller.ready, tick()]), { kind: event.type, message });
			assert.equal(exited, event.type === "exited");
			assert.equal(socket.destroys, 1);
		} finally { controller.dispose(); await controller.releaseObserver(); }
	});

	for (const event of [
		{ type: "surface_closed", requested: false },
		{ type: "surface_closed", requested: true },
		{ type: "backend_disconnected", surface: { kind: "other", id: "other" }, reason: "private detail" },
	] as const) it(`rejects the active attempt on ${event.type}${event.type === "surface_closed" ? ` requested=${event.requested}` : ""} with the socket open`, async () => {
		const { server, dependencies } = fakeHostDependencies();
		const controller = await createChildHostController({ runtime, backend: createConformanceBackend(), runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal }, dependencies);
		const lease = controller.lease as ConformanceLease;
		try {
			const socket = connectFakeHost(server);
			await controller.ready;
			const attempt = controller.startAttempt({ attemptId: "a", command: "node", args: [], cwd: os.tmpdir(), environment: {} });
			for (const surface of [{ ...lease.handle.surface, kind: "other" }, { ...lease.handle.surface, id: "other" }]) {
				lease.push({ type: "surface_closed", surface, requested: false });
				lease.push({ type: "exited", surface, status: 0, signal: null });
			}
			assert.equal(await Promise.race([attempt, controller.hostExit, tick()]), undefined);
			lease.push(event);
			await assert.rejects(Promise.race([attempt, tick()]), {
				name: ChildHostLeaseError.name, kind: event.type,
				message: event.type === "surface_closed" ? "External execution surface closed unexpectedly" : "External execution backend disconnected",
			});
			assert.equal(socket.destroys, 0);
			assert.equal(await Promise.race([controller.hostExit, tick()]), undefined);
			lease.push({ type: "exited", status: 1, signal: null });
			assert.deepEqual(await Promise.race([controller.hostExit, tick()]), { status: 1, signal: null });
			const shutdown = controller.shutdown();
			serverSocketAck(server);
			await shutdown;
		} finally { controller.dispose(); await controller.releaseObserver(); }
	});

	it("keeps late child exit, host exit and shutdown acknowledgement observable through teardown", async () => {
		const { server, dependencies } = fakeHostDependencies();
		const controller = await createChildHostController({ runtime, backend: createConformanceBackend(), runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal }, dependencies);
		const lease = controller.lease as ConformanceLease;
		try {
			const socket = connectFakeHost(server);
			await controller.ready;
			const attempt = controller.startAttempt({ attemptId: "a", command: "node", args: [], cwd: os.tmpdir(), environment: {} });
			const correlation = { protocolVersion: CHILD_HOST_PROTOCOL_VERSION, runId: "run", childId: "child", attemptId: "a" };
			socket.emit("data", encodeChildHostMessage({ ...correlation, kind: "attempt_started" }));
			controller.beginTeardown();
			controller.beginTeardown();
			lease.push({ type: "surface_closed", requested: false });
			lease.push({ type: "backend_disconnected", reason: "during cleanup" });
			assert.equal(await Promise.race([attempt, controller.hostExit, tick()]), undefined);
			socket.emit("data", encodeChildHostMessage({ ...correlation, kind: "attempt_exited", status: null, signal: "SIGHUP" }));
			assert.deepEqual(await attempt, { status: null, signal: "SIGHUP" });
			const shutdown = controller.shutdown();
			lease.push({ type: "surface_closed", requested: true });
			lease.push({ type: "backend_disconnected", reason: "during shutdown" });
			lease.push({ type: "exited", status: 0, signal: null });
			assert.deepEqual(await Promise.race([controller.hostExit, shutdown, tick()]), { status: 0, signal: null });
			serverSocketAck(server);
			await shutdown;
			assert.equal(socket.destroys, 0);
		} finally { controller.dispose(); await controller.releaseObserver(); }
	});

	for (const earlyReady of [false, true]) it(`detaches launch cancellation at readiness (early=${earlyReady})`, async () => {
		const aborter = new AbortController();
		const { server, dependencies } = fakeHostDependencies();
		let launchSignal!: AbortSignal;
		const selectedBackend = { ...backend, async launch(request) {
			launchSignal = request.signal;
			if (earlyReady) { connectFakeHost(server); aborter.abort(); }
			return emptyLease();
		} };
		const controller = await createChildHostController({ runtime, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal }, dependencies);
		if (!earlyReady) connectFakeHost(server);
		await controller.ready;
		aborter.abort();
		try {
			assert.notEqual(launchSignal, aborter.signal);
			assert.equal(launchSignal.aborted, false);
			const shutdown = controller.shutdown();
			serverSocketAck(server);
			await shutdown;
		} finally { controller.dispose(); }
	});

	it("forwards cancellation before readiness to launch", async () => {
		const aborter = new AbortController();
		const { dependencies } = fakeHostDependencies();
		let launchSignal!: AbortSignal;
		const selectedBackend = { ...backend, async launch(request) { launchSignal = request.signal; return emptyLease(); } };
		const controller = await createChildHostController({ runtime, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: aborter.signal }, dependencies);
		aborter.abort();
		await assert.rejects(controller.ready, /launch aborted/);
		assert.equal(launchSignal.aborted, true);
		controller.dispose();
	});

	it("observes only matching host exit independently of child exit and retains resources until disposal", async () => {
		const { server, dependencies } = fakeHostDependencies();
		let push!: (event: ExecutionBackendEvent) => void;
		let end!: () => void;
		let releases = 0;
		let directory = "";
		const events = { async *[Symbol.asyncIterator]() {
			while (true) {
				const event = await new Promise<ExecutionBackendEvent | undefined>(resolve => { push = resolve; end = () => resolve(undefined); });
				if (!event) return;
				yield event;
			}
		} };
		const selectedBackend = { ...backend, async launch(request) {
			directory = path.dirname(request.environment[PI_COHORT_CHILD_HOST_CONFIG]);
			return { ...emptyLease(), events, async release() { releases++; } };
		} };
		const controller = await createChildHostController({ runtime, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal }, dependencies);
		const socket = connectFakeHost(server);
		await controller.ready;
		try {
			assert.ok(controller.hostExit instanceof Promise);
			let observed = false;
			void controller.hostExit.then(() => { observed = true; });
			for (const event of [
				{ type: "exited", surface: { kind: "test", id: "other" }, status: 0, signal: null },
				{ type: "exited", surface: { kind: "other", id: "1" }, status: 0, signal: null },
				{ type: "surface_closed", surface: { kind: "test", id: "1" }, requested: true },
			]) { push({ ...event, timestamp: 0, source: "mux" } as ExecutionBackendEvent); await tick(); assert.equal(observed, false); }
			const attempt = controller.startAttempt({ attemptId: "a", command: "node", args: [], cwd: os.tmpdir(), environment: {} });
			let childObserved = false;
			void attempt.then(() => { childObserved = true; });
			push({ type: "exited", surface: { kind: "test", id: "1" }, status: null, signal: "SIGTERM", timestamp: 0, source: "mux" });
			assert.deepEqual(await controller.hostExit, { status: null, signal: "SIGTERM" });
			assert.equal(childObserved, false);
			for (const message of [{ kind: "attempt_started", attemptId: "a" }, { kind: "attempt_exited", attemptId: "a", status: 0, signal: null }]) socket.emit("data", encodeChildHostMessage({ protocolVersion: 1, runId: "run", childId: "child", ...message }));
			assert.deepEqual(await attempt, { status: 0, signal: null });
			const shutdown = controller.shutdown(); serverSocketAck(server); await shutdown;
			assert.equal(fs.existsSync(directory), true);
			assert.equal(releases, 0);
			assert.equal(socket.destroys, 0);
			await controller.releaseObserver();
			assert.equal(releases, 1);
			controller.dispose(); controller.dispose();
			assert.equal(socket.destroys, 1);
			assert.equal(fs.existsSync(directory), false);
		} finally { end?.(); controller.dispose(); }
	});

	for (const action of ["disconnect", "ack", "exhaustion", "disposal"]) it(`does not infer host exit from ${action}`, async () => {
		const { server, dependencies } = fakeHostDependencies();
		let releases = 0;
		const controller = await createChildHostController({ runtime, backend: { ...backend, async launch() { return { ...emptyLease(), async release() { releases++; } }; } }, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal }, dependencies);
		const socket = connectFakeHost(server); await controller.ready;
		try {
			assert.ok(controller.hostExit instanceof Promise);
			let observed = false; void controller.hostExit.then(() => { observed = true; });
			if (action === "ack") { const pending = controller.shutdown(); serverSocketAck(server); await pending; }
			if (action === "disconnect" || action === "disposal") {
				const pending = controller.startAttempt({ attemptId: "a", command: "node", args: [], cwd: os.tmpdir(), environment: {} });
				if (action === "disconnect") socket.destroy(); else controller.dispose();
				await assert.rejects(pending, /disconnected/);
			}
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(observed, false); assert.equal(releases, 0);
			await controller.releaseObserver(); assert.equal(releases, 1);
			controller.dispose(); controller.dispose();
			await assert.rejects(controller.startAttempt({ attemptId: "b", command: "node", args: [], cwd: os.tmpdir(), environment: {} }), /disconnected/);
		} finally { controller.dispose(); }
	});
});

describe("execution child host launch options", () => {
	async function launchRequest(settings?: Record<string, unknown>, titled = true): Promise<ExecutionSurfaceRequest> {
		const { dependencies } = fakeHostDependencies();
		let launched!: ExecutionSurfaceRequest;
		const selectedBackend: ExecutionBackend = { ...backend, async launch(request) { launched = request; return emptyLease(); } };
		const controller = await createChildHostController({
			runtime, backend: selectedBackend, runId: "run", childId: "child", cwd: os.tmpdir(), signal: new AbortController().signal,
			...(titled ? { title: "worker" } : {}),
			...(settings === undefined ? {} : { settings }),
		}, dependencies);
		controller.dispose();
		return launched;
	}
	// The host config lives in a fresh private directory on every launch, and each launch has its own signal.
	function comparable(request: ExecutionSurfaceRequest) {
		const { signal, environment: { [PI_COHORT_CHILD_HOST_CONFIG]: hostConfig, ...environment }, ...rest } = request;
		assert.equal(path.basename(hostConfig), "host.json");
		assert.ok(signal instanceof AbortSignal);
		return { ...rest, environment };
	}
	const options = (byBackend: unknown) => ({ subagents: { executionBackendOptions: byBackend } });

	it("passes the options written for this backend beside the title, and nothing else of the child's settings", async () => {
		const request = await launchRequest({ theme: "light", subagents: { disableBuiltins: true, executionBackendOptions: { test: { placement: "split", size: { columns: 80 } }, other: { placement: "tab" } } } });
		assert.deepEqual(request.awareness, { title: "worker", options: { placement: "split", size: { columns: 80 } } });
	});

	it("passes the options alone for a child without a title", async () => {
		assert.deepEqual((await launchRequest(options({ test: { placement: "split" } }), false)).awareness, { options: { placement: "split" } });
		assert.equal("awareness" in await launchRequest(undefined, false), false);
	});

	it("leaves the launch as it is when the child's settings hold no options for this backend", async () => {
		const plain = comparable(await launchRequest());
		assert.deepEqual(Object.keys(plain).sort(), ["args", "awareness", "childId", "command", "cwd", "environment", "runId"]);
		assert.deepEqual(plain.awareness, { title: "worker" });
		for (const settings of [{}, { theme: "light", test: { placement: "split" } }, { subagents: {} }, options({ other: { placement: "tab" } }), options({ test: "split" }), options({ test: ["split"] }), options({ test: null }), options("split")]) {
			assert.deepEqual(comparable(await launchRequest(settings)), plain, JSON.stringify(settings));
		}
	});

	it("changes nothing but awareness when the options are set", async () => {
		const { awareness: _set, ...withOptions } = comparable(await launchRequest(options({ test: { placement: "split" } })));
		const { awareness: _plain, ...without } = comparable(await launchRequest());
		assert.deepEqual(withOptions, without);
	});
});

function emptyLease() {
	return { handle: { protocolVersion: 1, backend: "test", surface: { kind: "test", id: "1" }, display: { label: "test", hint: "test" }, data: null }, events: { async *[Symbol.asyncIterator]() {} }, async reconcile() { return []; }, async release() {} };
}
function serverSocketAck(server: FakeServer): void {
	server.lastSocket!.emit("data", encodeChildHostMessage({ protocolVersion: 1, kind: "shutdown_ack", runId: "run", childId: "child" }));
}
