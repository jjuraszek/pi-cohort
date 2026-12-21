import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ChildHostFrameDecoder, encodeChildHostMessage, type ChildHostMessage } from "./child-host-protocol.ts";
import { PI_COHORT_CHILD_HOST_CONFIG } from "./child-host-runtime.ts";
import { backendOptions, type ChildSettings } from "../runs/shared/child-settings.ts";
import { ensureJitiCliPath } from "../runs/shared/jiti-cli.ts";
import type { ExecutionBackend, ExecutionBackendEvent, ExecutionBackendLease } from "./types.ts";
import { getPiSpawnCommand, PiRuntimeLaunchError, type PiRuntimeIdentity } from "../runs/shared/pi-spawn.ts";

export interface ChildHostAttempt { readonly attemptId: string; readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly environment: Readonly<Record<string, string>>; }
export interface ChildHostExit { readonly status: number | null; readonly signal: string | null; }
export interface ChildHostController { readonly lease: ExecutionBackendLease; readonly ready: Promise<void>; readonly hostExit: Promise<ChildHostExit>; beginTeardown(): void; dispose(): void; startAttempt(attempt: ChildHostAttempt): Promise<ChildHostExit>; shutdown(): Promise<void>; releaseObserver(): Promise<void>; }
export interface ChildHostControllerOptions { readonly runtime: PiRuntimeIdentity; readonly backend: ExecutionBackend; readonly runId: string; readonly childId: string; readonly cwd: string; readonly title?: string; readonly settings?: ChildSettings; readonly signal: AbortSignal; }
export interface ChildHostControllerDependencies { readonly fs?: typeof fs; readonly ensureJiti?: (root: string) => string | undefined; readonly childHostCommand?: () => { command: string; args: readonly string[] }; readonly platform?: NodeJS.Platform; readonly createServer?: typeof net.createServer; }

export class ChildHostLeaseError extends Error {
	readonly kind: "exited" | "surface_closed" | "backend_disconnected";
	static readonly beforeReady = {
		exited: "External host exited before becoming ready",
		surface_closed: "External surface closed before host became ready",
		backend_disconnected: "External backend disconnected before host became ready",
	} as const;

	static readonly duringAttempt = {
		surface_closed: "External execution surface closed unexpectedly",
		backend_disconnected: "External execution backend disconnected",
	} as const;

	constructor(kind: ChildHostLeaseError["kind"], message: string) {
		super(message);
		this.name = "ChildHostLeaseError";
		this.kind = kind;
	}
}

/** The controller knows the start frame was not submitted to the socket. */
export class ChildHostAttemptDispatchError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "ChildHostAttemptDispatchError";
	}
}

const HOST_ENVIRONMENT_KEYS = ["PATH", "HOME", "TMPDIR", "SystemRoot"] as const;
function childHostCommand(runtime: PiRuntimeIdentity, ensureJiti: (root: string) => string | undefined): { command: string; args: readonly string[] } {
	getPiSpawnCommand([], runtime);
	const jiti = ensureJiti(runtime.piPackageRoot);
	if (!jiti) throw new PiRuntimeLaunchError(`jiti for selected Pi installation ${runtime.piPackageRoot} could not be found`);
	return { command: runtime.nodeExecPath, args: [jiti, path.resolve(path.dirname(fileURLToPath(import.meta.url)), "child-host-runtime.ts")] };
}
function disconnected(phase: string): Error { return new Error(`child host disconnected ${phase}`); }
function aborted(): Error { return new Error("child host launch aborted"); }

export async function createChildHostController(options: ChildHostControllerOptions, dependencies: ChildHostControllerDependencies = {}): Promise<ChildHostController> {
	const platform = dependencies.platform ?? process.platform;
	if (platform === "win32") throw new Error("external terminal mux child host is unsupported on win32");
	if (options.signal.aborted) throw aborted();
	const fileSystem = dependencies.fs ?? fs;
	let directory: string | undefined;
	let socketPath: string | undefined;
	let configPath: string | undefined;
	let server: net.Server | undefined;
	let socket: net.Socket | undefined;
	let closed = false;
	let disposed = false;
	const launchAborter = new AbortController();
	let abortListener: (() => void) | undefined;
	const cleanup = () => {
		if (abortListener) options.signal.removeEventListener("abort", abortListener);
		abortListener = undefined;
		try { socket?.destroy(); } catch {}
		try { server?.close(); } catch {}
		if (socketPath) try { fileSystem.unlinkSync(socketPath); } catch {}
		if (configPath) try { fileSystem.unlinkSync(configPath); } catch {}
		if (directory) try { fileSystem.rmdirSync(directory); } catch {}
	};
	try {
		directory = fileSystem.mkdtempSync(path.join(os.tmpdir(), "pi-cohort-host-"));
		socketPath = path.join(directory, "host.sock");
		configPath = path.join(directory, "host.json");
		if (Buffer.byteLength(socketPath) >= 100) throw new Error("child host socket path exceeds platform limit");
		fileSystem.chmodSync(directory, 0o700);
		let descriptor: number | undefined;
		try {
			descriptor = fileSystem.openSync(configPath, "wx", 0o600);
			fileSystem.writeFileSync(descriptor, JSON.stringify({ protocolVersion: 1, socketPath, runId: options.runId, childId: options.childId, surfaceEnvironmentPrefixes: options.backend.surfaceEnvironmentPrefixes ?? [] }));
		} finally { if (descriptor !== undefined) fileSystem.closeSync(descriptor); }

		let teardown = false;
		let ready = false;
		let releasePromise: Promise<void> | undefined;
		let active: { readonly attemptId: string; started: boolean; resolve: (exit: ChildHostExit) => void; reject: (error: Error) => void } | undefined;
		let pendingShutdown: { resolve: () => void; reject: (error: Error) => void } | undefined;
		let resolveReady: (() => void) | undefined;
		let rejectReady: ((error: Error) => void) | undefined;
		const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
		void readyPromise.catch(() => {});
		let disconnectCause: Error | undefined;
		const attemptedIds = new Set<string>();
		const fail = (cause: Error) => {
			if (closed) return;
			closed = true;
			rejectReady?.(cause); rejectReady = undefined;
			if (active) { active.reject(cause); active = undefined; }
			if (pendingShutdown) { pendingShutdown.reject(cause); pendingShutdown = undefined; }
			if (!ready) cleanup();
		};
		const disconnect = () => {
			if (closed) return;
			const cause = disconnected(!ready ? "before ready" : active ? "during attempt" : pendingShutdown ? "before shutdown acknowledgement" : "after ready");
			disconnectCause = cause;
			fail(cause);
		};
		server = (dependencies.createServer ?? net.createServer)(connection => {
			if (socket || closed) { connection.destroy(); return; }
			connection.on("error", disconnect);
			socket = connection;
			const decoder = new ChildHostFrameDecoder();
			connection.on("data", data => {
				let messages: ChildHostMessage[];
				try { messages = decoder.push(data); } catch { connection.destroy(); return; }
				for (const message of messages) {
					if (message.runId !== options.runId || message.childId !== options.childId) { connection.destroy(); return; }
					if (!ready) {
						if (message.kind !== "host_ready") { connection.destroy(); return; }
						ready = true;
						if (abortListener) options.signal.removeEventListener("abort", abortListener);
						abortListener = undefined;
						resolveReady?.(); resolveReady = undefined; rejectReady = undefined; continue;
					}
					if (message.kind === "attempt_started" && active?.attemptId === message.attemptId && !active.started) { active.started = true; continue; }
					if (message.kind === "attempt_spawn_error" && active?.attemptId === message.attemptId) {
						const pending = active; active = undefined; pending.reject(new PiRuntimeLaunchError(`child host attempt spawn error for ${options.runtime.nodeExecPath} ${options.runtime.piEntryPath}`)); continue;
					}
					if (message.kind === "attempt_exited" && active?.attemptId === message.attemptId && active.started) {
						const pending = active; active = undefined; pending.resolve({ status: message.status, signal: message.signal }); continue;
					}
					if (message.kind === "shutdown_ack" && pendingShutdown && !active) {
						const pending = pendingShutdown; pendingShutdown = undefined; closed = true; pending.resolve(); continue;
					}
					connection.destroy(); return;
				}
			});
			connection.once("close", disconnect);
		});
		server.once("error", cause => fail(cause instanceof Error ? cause : new Error("child host server error")));
		abortListener = () => { launchAborter.abort(); fail(aborted()); };
		options.signal.addEventListener("abort", abortListener, { once: true });
		await new Promise<void>((resolve, reject) => server!.listen(socketPath!, () => resolve()).once("error", reject));
		fileSystem.chmodSync(socketPath, 0o600);
		if (options.signal.aborted) throw aborted();
		const environment: Record<string, string> = { [PI_COHORT_CHILD_HOST_CONFIG]: configPath };
		for (const key of HOST_ENVIRONMENT_KEYS) if (process.env[key]) environment[key] = process.env[key]!;
		const host = dependencies.childHostCommand?.() ?? childHostCommand(options.runtime, dependencies.ensureJiti ?? ensureJitiCliPath);
		const launchOptions = backendOptions(options.settings, options.backend.name);
		const awareness = { ...(options.title === undefined ? {} : { title: options.title }), ...(launchOptions === undefined ? {} : { options: launchOptions }) };
		const lease = await options.backend.launch({
			command: host.command,
			args: host.args,
			cwd: options.cwd,
			environment,
			runId: options.runId,
			childId: options.childId,
			signal: launchAborter.signal,
			...(Object.keys(awareness).length === 0 ? {} : { awareness }),
		});
		let resolveHostExit!: (exit: ChildHostExit) => void;
		const hostExit = new Promise<ChildHostExit>(resolve => { resolveHostExit = resolve; });
		const matchesLeasedSurface = (event: ExecutionBackendEvent) =>
			event.surface.kind === lease.handle.surface.kind && event.surface.id === lease.handle.surface.id;
		void (async () => {
			try {
				for await (const event of lease.events) {
					if (disposed) break;
					if (event.type !== "backend_disconnected" && !matchesLeasedSurface(event)) continue;
					if (event.type === "exited") resolveHostExit({ status: event.status, signal: event.signal });
					if (closed || teardown) continue;
					if (event.type !== "exited" && event.type !== "surface_closed" && event.type !== "backend_disconnected") continue;
					if (!ready) {
						fail(new ChildHostLeaseError(event.type, ChildHostLeaseError.beforeReady[event.type]));
					} else if (active && !pendingShutdown && event.type !== "exited") {
						const pending = active;
						active = undefined;
						pending.reject(new ChildHostLeaseError(event.type, ChildHostLeaseError.duringAttempt[event.type]));
					}
				}
			} catch { /* Missing exit evidence remains unconfirmed. */ }
		})();
		return {
			hostExit,
			beginTeardown() { teardown = true; },
			dispose() {
				if (disposed) return;
				disposed = true;
				fail(disconnected("after disposal"));
				attemptedIds.clear();
				cleanup();
			},
			lease,
			ready: readyPromise,
			startAttempt(attempt) {
				return new Promise<ChildHostExit>((resolve, reject) => {
					let pending: typeof active;
					try {
						if (socket?.writableEnded || socket?.destroyed) disconnect();
						if (closed || !socket || !ready) throw disconnectCause ?? disconnected("before ready");
						if (pendingShutdown) throw new Error("child host is shutting down");
						if (active) throw new Error("child host is busy");
						const { attemptId } = attempt;
						if (!attemptId) throw new Error("attemptId is required");
						if (attemptedIds.has(attemptId)) throw new Error("child host attemptId has already been used");
						const frame = encodeChildHostMessage({ protocolVersion: 1, kind: "start_attempt", runId: options.runId, childId: options.childId, ...attempt });
						pending = active = { attemptId, started: false, resolve, reject };
						// Once submitted, a transport failure cannot rule out a child that already ran.
						socket.write(frame, error => { if (error && active === pending) fail(disconnected("during attempt")); });
						attemptedIds.add(attemptId);
					} catch (cause) {
						if (pending && active === pending) active = undefined;
						reject(new ChildHostAttemptDispatchError(cause));
					}
				});
			},
			shutdown() {
				if (socket?.writableEnded || socket?.destroyed) disconnect();
				if (closed) return disconnectCause ? Promise.reject(disconnectCause) : Promise.resolve();
				if (!socket || !ready) return Promise.reject(disconnectCause ?? disconnected("before ready"));
				if (active || pendingShutdown) return Promise.reject(new Error("child host is busy"));
				return new Promise<void>((resolve, reject) => {
					pendingShutdown = { resolve, reject };
					socket!.write(encodeChildHostMessage({ protocolVersion: 1, kind: "shutdown_host", runId: options.runId, childId: options.childId }), error => { if (error) fail(disconnected("before shutdown acknowledgement")); });
				});
			},
			releaseObserver() {
				return (releasePromise ??= lease.release().catch(error => {
					releasePromise = undefined;
					throw error;
				}));
			},
		};
	} catch (cause) {
		closed = true;
		cleanup();
		throw cause;
	}
}
