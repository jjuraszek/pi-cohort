import * as fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import * as path from "node:path";

export const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent";

export type PiRuntimeIdentity = NodePiRuntimeIdentity | BunBinaryPiRuntimeIdentity;

export interface BunBinaryPiRuntimeIdentity {
	readonly kind: "bun-binary";
	readonly execPath: string;
}

export interface NodePiRuntimeIdentity {
	readonly kind: "node";
	readonly nodeExecPath: string;
	readonly piEntryPath: string;
	readonly piPackageRoot: string;
}

export class PiRuntimeLaunchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PiRuntimeLaunchError";
	}
}

function canonicalPath(value: string | undefined, source: string): string {
	if (!value) throw new PiRuntimeLaunchError(`${source}: runtime path was not recorded`);
	try {
		return fs.realpathSync.native(value);
	} catch (error) {
		throw new PiRuntimeLaunchError(`${source} ${value}: ${String(error)}`);
	}
}

function owningPackageRoot(entry: string): string {
	let dir = path.dirname(entry);
	while (true) {
		const manifest = path.join(dir, "package.json");
		if (fs.existsSync(manifest)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(manifest, "utf-8"));
				if (pkg?.name !== PI_CODING_AGENT_PACKAGE) {
					throw new PiRuntimeLaunchError(`${entry}: owning package ${manifest} is not ${PI_CODING_AGENT_PACKAGE}`);
				}
				const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
				if (typeof bin !== "string" || !bin) {
					throw new PiRuntimeLaunchError(`${manifest}: missing declared Pi bin for ${entry}`);
				}
				if (canonicalPath(path.resolve(dir, bin), "Declared Pi bin") !== entry) {
					throw new PiRuntimeLaunchError(`${entry}: does not match declared Pi bin in ${manifest}`);
				}
				return dir;
			} catch (error) {
				if (error instanceof PiRuntimeLaunchError) throw error;
				throw new PiRuntimeLaunchError(`${manifest} for ${entry}: ${String(error)}`);
			}
		}
		if (dir === path.dirname(dir)) throw new PiRuntimeLaunchError(`${entry}: no owning ${PI_CODING_AGENT_PACKAGE} package`);
		dir = path.dirname(dir);
	}
}

function checkAvailability(file: string, executable: boolean): void {
	try {
		if (!fs.statSync(file).isFile()) throw new Error("not a file");
		fs.accessSync(file, executable ? fs.constants.X_OK : fs.constants.R_OK);
	} catch (error) {
		throw new PiRuntimeLaunchError(`${file}: ${String(error)}`);
	}
}

function identifyFromEntry(entry: string | undefined): { piEntryPath: string; piPackageRoot: string } {
	const piEntryPath = canonicalPath(entry, "Pi entry");
	checkAvailability(piEntryPath, false);
	const piPackageRoot = canonicalPath(owningPackageRoot(piEntryPath), "Pi package root");
	return { piEntryPath, piPackageRoot };
}

function readPiManifest(manifest: string) {
	try {
		const pkg = JSON.parse(fs.readFileSync(manifest, "utf-8"));
		if (pkg?.name !== PI_CODING_AGENT_PACKAGE) {
			throw new PiRuntimeLaunchError(`${manifest}: installation is not ${PI_CODING_AGENT_PACKAGE}`);
		}
		return pkg;
	} catch (error) {
		if (error instanceof PiRuntimeLaunchError) throw error;
		throw new PiRuntimeLaunchError(`${manifest}: ${String(error)}`);
	}
}

function identifyFromInstallRoot(installRoot: string): { piEntryPath: string; piPackageRoot: string } {
	const piPackageRoot = canonicalPath(installRoot, "Pi installation root");
	const manifest = path.join(piPackageRoot, "package.json");
	const pkg = readPiManifest(manifest);
	const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
	if (typeof bin !== "string" || !bin) throw new PiRuntimeLaunchError(`${manifest}: missing declared Pi bin`);
	const piEntryPath = canonicalPath(path.resolve(piPackageRoot, bin), "Declared Pi bin");
	checkAvailability(piEntryPath, false);
	const owner = canonicalPath(owningPackageRoot(piEntryPath), "Pi package root");
	if (owner !== piPackageRoot) {
		throw new PiRuntimeLaunchError(`${piEntryPath}: owning package ${owner} does not match installation ${piPackageRoot}`);
	}
	return { piEntryPath, piPackageRoot };
}

function isBunEntry(entry: string): boolean {
	return /^\/\$bunfs\/.+/.test(entry)
		|| /^\/(?:~BUN|%7EBUN)\/.+/i.test(entry)
		|| /^[A-Za-z]:[/\\](?:~BUN|%7EBUN)[/\\].+/i.test(entry);
}

export function capturePiRuntime({
	execPath = process.execPath,
	argv1 = process.argv[1],
	installRoot,
	bunVersion = process.versions.bun,
	nodeVersion = bunVersion ? undefined : process.versions.node,
	isSea,
}: { execPath?: string; argv1?: string; installRoot?: string; bunVersion?: string; nodeVersion?: string; isSea?: boolean } = {}): PiRuntimeIdentity {
	if (bunVersion && isBunEntry(argv1)) {
		const binary = canonicalPath(execPath, "Compiled Pi executable");
		checkAvailability(binary, true);
		if (installRoot !== undefined) {
			const manifest = path.join(installRoot, "package.json");
			if (fs.existsSync(manifest)) readPiManifest(manifest);
		}
		return { kind: "bun-binary", execPath: binary };
	}
	// A Node single-executable app reports a Node version but cannot run an arbitrary Pi script.
	if (!nodeVersion || (isSea ?? (isBuiltin("node:sea") && createRequire(import.meta.url)("node:sea").isSea()))) {
		throw new PiRuntimeLaunchError(`${execPath}: expected Node or a compiled Bun Pi executable`);
	}
	const nodeExecPath = canonicalPath(execPath, "Node executable");
	checkAvailability(nodeExecPath, true);
	try {
		return { kind: "node", nodeExecPath, ...identifyFromEntry(argv1) };
	} catch (error) {
		if (!(error instanceof PiRuntimeLaunchError) || installRoot === undefined) throw error;
		return { kind: "node", nodeExecPath, ...identifyFromInstallRoot(installRoot) };
	}
}

export function parsePiRuntime(value: unknown, source: string): PiRuntimeIdentity {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new PiRuntimeLaunchError(`${source}: original runtime was not recorded; a new run is required`);
	}
	const record = value as Record<string, unknown>;
	function runtimePath(field: string): string {
		const file = record[field];
		if (typeof file !== "string" || !path.isAbsolute(file)) {
			throw new PiRuntimeLaunchError(`${source}: invalid runtime ${field} ${String(file)}; a new run is required`);
		}
		return file;
	}
	if (record.kind === "bun-binary" && !["nodeExecPath", "piEntryPath", "piPackageRoot"].some(field => field in record)) {
		return { kind: "bun-binary", execPath: runtimePath("execPath") };
	}
	if ((record.kind === "node" || !("kind" in record)) && !("execPath" in record)) {
		return {
			kind: "node",
			nodeExecPath: runtimePath("nodeExecPath"),
			piEntryPath: runtimePath("piEntryPath"),
			piPackageRoot: runtimePath("piPackageRoot"),
		};
	}
	throw new PiRuntimeLaunchError(`${source}: invalid runtime identity; a new run is required`);
}

export function piRuntimeEquals(a: PiRuntimeIdentity, b: PiRuntimeIdentity): boolean {
	if (a.kind === "bun-binary") return b.kind === "bun-binary" && a.execPath === b.execPath;
	return b.kind === "node" && a.nodeExecPath === b.nodeExecPath
		&& a.piEntryPath === b.piEntryPath && a.piPackageRoot === b.piPackageRoot;
}

export function formatPiRuntimeTarget(runtime: PiRuntimeIdentity): string {
	return runtime.kind === "bun-binary" ? `compiled Pi executable ${runtime.execPath}` : `${runtime.nodeExecPath} ${runtime.piEntryPath}`;
}

export function getPiSpawnCommand(args: string[], runtime: PiRuntimeIdentity): { command: string; args: string[] } {
	if (runtime.kind === "bun-binary") {
		checkAvailability(runtime.execPath, true);
		return { command: runtime.execPath, args };
	}
	checkAvailability(runtime.nodeExecPath, true);
	checkAvailability(runtime.piEntryPath, false);
	const root = owningPackageRoot(runtime.piEntryPath);
	if (root !== runtime.piPackageRoot) {
		throw new PiRuntimeLaunchError(`${runtime.piEntryPath}: owning package ${root} does not match ${runtime.piPackageRoot}`);
	}
	return { command: runtime.nodeExecPath, args: [runtime.piEntryPath, ...args] };
}
