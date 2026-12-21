import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { getPiSpawnCommand, PI_CODING_AGENT_PACKAGE, PiRuntimeLaunchError, type PiRuntimeIdentity } from "./pi-spawn.ts";

function resolveJitiCliFromPackageJson(packageJsonPath: string): string | undefined {
	if (!fs.existsSync(packageJsonPath)) return undefined;
	const packageRoot = path.dirname(packageJsonPath);
	const pkg = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as {
		bin?: string | Record<string, string>;
	};
	const binField = pkg.bin;
	const binPath = typeof binField === "string"
		? binField
		: binField?.jiti ?? Object.values(binField ?? {})[0];
	const candidates = [binPath, "lib/jiti-cli.mjs"].filter((candidate): candidate is string => Boolean(candidate));
	for (const candidate of candidates) {
		const cliPath = path.resolve(packageRoot, candidate);
		if (fs.existsSync(cliPath)) return cliPath;
	}
	return undefined;
}

function resolveJitiCliPath(piPackageRoot: string): string | undefined {
	const require = createRequire(path.join(piPackageRoot, "package.json"));
	const candidates = [
		() => require.resolve("jiti/package.json"),
		() => path.join(piPackageRoot, "node_modules", "jiti", "package.json"),
	];
	for (const candidate of candidates) {
		try {
			const cliPath = resolveJitiCliFromPackageJson(candidate());
			if (cliPath) return cliPath;
		} catch {
			// Package exports may hide package.json; try the selected install's layout.
		}
	}
	return undefined;
}

// Pi's extension loader aliases these to its own copies; the detached runner boots
// under the bare jiti CLI, so it gets the same map through JITI_ALIAS.
const HOST_ALIASED_SPECIFIERS = ["typebox", "typebox/compile", "typebox/value", PI_CODING_AGENT_PACKAGE];

export function resolveHostModuleAliases(piPackageRoot: string): Record<string, string> {
	const require = createRequire(path.join(piPackageRoot, "package.json"));
	const aliases: Record<string, string> = {};
	for (const specifier of HOST_ALIASED_SPECIFIERS) {
		try {
			// Pi's loader binds its own ESM entry directly rather than resolving it as a dependency.
			const request = specifier === PI_CODING_AGENT_PACKAGE ? path.join(piPackageRoot, "dist", "index.js") : specifier;
			aliases[specifier] = require.resolve(request);
		} catch (cause) {
			throw new Error(`Cannot resolve required alias ${specifier} from selected Pi installation ${piPackageRoot}`, { cause });
		}
	}
	return aliases;
}

export function createJitiCliResolver(deps: { resolve?: (piPackageRoot: string) => string | undefined; exists?: (p: string) => boolean } = {}): (piPackageRoot: string) => string | undefined {
	const resolve = deps.resolve ?? resolveJitiCliPath;
	const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
	return (piPackageRoot) => {
		const cliPath = resolve(piPackageRoot);
		return cliPath && exists(cliPath) ? cliPath : undefined;
	};
}

export const ensureJitiCliPath = createJitiCliResolver();

const verifiedInterpreters = new Set<string>();

function verifyBunInterpreter(execPath: string): void {
	if (verifiedInterpreters.has(execPath)) return;
	// A binary ignoring BUN_BE_BUN could treat the helper path as a Pi prompt.
	const probe = spawnSync(execPath, ["--eval", "process.stdout.write('pi-cohort-bun:' + (process.versions.bun ?? ''))"], {
		env: { ...process.env, BUN_BE_BUN: "1" }, encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", windowsHide: true,
	});
	if (probe.error !== undefined || probe.status !== 0 || !/^pi-cohort-bun:\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(probe.stdout)) {
		throw new PiRuntimeLaunchError(`Cannot run ${execPath} as a Bun interpreter with BUN_BE_BUN=1`);
	}
	verifiedInterpreters.add(execPath);
}

export function getHelperScriptCommand(
	scriptPath: string, args: string[], runtime: PiRuntimeIdentity,
	options: {
		aliases?: boolean;
		ensureJiti?: typeof ensureJitiCliPath;
		hostAliases?: typeof resolveHostModuleAliases;
		verifyBunInterpreter?: typeof verifyBunInterpreter;
	} = {},
): { command: string; args: string[]; env: Record<string, string> } {
	const { command } = getPiSpawnCommand([], runtime);
	if (runtime.kind === "bun-binary") {
		(options.verifyBunInterpreter ?? verifyBunInterpreter)(command);
		return { command, args: [scriptPath, ...args], env: { BUN_BE_BUN: "1" } };
	}
	const jiti = (options.ensureJiti ?? ensureJitiCliPath)(runtime.piPackageRoot);
	if (!jiti) throw new PiRuntimeLaunchError(`jiti for selected Pi installation ${runtime.piPackageRoot} could not be found`);
	const env: Record<string, string> = {};
	if (options.aliases) {
		const aliases = (options.hostAliases ?? resolveHostModuleAliases)(runtime.piPackageRoot);
		if (Object.keys(aliases).length) env.JITI_ALIAS = JSON.stringify(aliases);
	}
	return { command, args: [jiti, scriptPath, ...args], env };
}
