import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { discoverAgents, discoverAgentsAll, resolveExtensionConfig } from "../../src/agents/agents.ts";
import { handleCreate } from "../../src/agents/agent-management.ts";
import { clearSkillCache, discoverAvailableSkills, resolveSkillPath } from "../../src/agents/skills.ts";
import { loadRunsForAgent, recordRun } from "../../src/runs/shared/run-history.ts";
import { cleanupAllArtifactDirs } from "../../src/shared/artifacts.ts";
import { getAgentDir } from "../../src/shared/utils.ts";

describe("pinned profile storage", () => {
	for (const profile of ["unset", "empty", "tilde", "relative", "absolute"] as const) {
		it(`pins ${profile} profile roots before cwd changes`, () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cohort-profile-"));
			try {
				const home = path.join(root, "home");
				const initialCwd = path.join(root, "initial");
				const laterCwd = path.join(root, "later");
				for (const dir of [home, initialCwd, laterCwd]) fs.mkdirSync(dir);
				const configured = {
					unset: undefined,
					empty: "",
					tilde: "~/selected",
					relative: "selected",
					absolute: path.join(root, "selected"),
				}[profile];
				const expected = profile === "unset" || profile === "empty"
					? path.join(home, ".pi", "agent")
					: profile === "tilde" ? path.join(home, "selected")
						: path.resolve(fs.realpathSync(initialCwd), configured!);
				const env = { ...process.env, HOME: home, USERPROFILE: home };
				delete env.PI_CODING_AGENT_DIR;
				if (configured !== undefined) env.PI_CODING_AGENT_DIR = configured;
				const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
					import assert from "node:assert/strict";
					import path from "node:path";
					import os from "node:os";
					import fs from "node:fs";
					const storage = await import(${JSON.stringify(new URL("../../src/shared/types.ts", import.meta.url).href)});
					const expected = ${JSON.stringify(expected)};
					assert.equal(storage.RUN_STATE_ROOT_DIR, path.join(expected, "pi-cohort"));
					const leaf = await import(${JSON.stringify(new URL("../../src/shared/agent-dir.ts", import.meta.url).href)});
					const utils = await import(${JSON.stringify(new URL("../../src/shared/utils.ts", import.meta.url).href)});
					assert.equal(utils.getAgentDir, leaf.getAgentDir);
					assert.equal(path.resolve(leaf.getAgentDir()), expected);
					process.chdir(${JSON.stringify(laterCwd)});
					process.env.PI_CODING_AGENT_DIR = "changed";
					assert.equal(leaf.getAgentDir(), "changed");
					assert.equal(leaf.PINNED_AGENT_DIR, expected);
					assert.equal(leaf.PINNED_AGENT_DIR_OVERRIDE, ${configured ? "expected" : "undefined"});
					assert.equal(storage.RUN_STATE_ROOT_DIR, path.join(expected, "pi-cohort"));
					assert.equal(storage.ASYNC_DIR, path.join(storage.RUN_STATE_ROOT_DIR, "async-subagent-runs"));
					assert.equal(path.dirname(storage.TEMP_ROOT_DIR), os.tmpdir());
					for (const [key, child] of [["RESULTS_DIR", "async-subagent-results"], ["LEGACY_ASYNC_DIR", "async-subagent-runs"], ["CHAIN_RUNS_DIR", "chain-runs"], ["TEMP_ARTIFACTS_DIR", "artifacts"]]) {
						assert.equal(storage[key], path.join(storage.TEMP_ROOT_DIR, child));
					}
					assert.deepEqual(fs.readdirSync(${JSON.stringify(home)}), []);
				`], { cwd: initialCwd, env, encoding: "utf8" });
				assert.equal(result.status, 0, result.stderr);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	}
});

describe("a child's agent directory", () => {
	function probe(env: Record<string, string>, script: string): unknown {
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
			const agentDir = await import(${JSON.stringify(new URL("../../src/shared/agent-dir.ts", import.meta.url).href)});
			const storage = await import(${JSON.stringify(new URL("../../src/shared/types.ts", import.meta.url).href)});
			console.log(JSON.stringify(${script}));
		`], { env: { ...process.env, ...env }, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	}
	const pin = (env: string) => `(() => { const env = ${env}; agentDir.pinChildAgentDir(env); return env.PI_CODING_AGENT_DIR ?? null; })()`;
	const parent = path.resolve("parent-profile");
	const overlay = path.resolve("overlay-profile");

	it("pins a child without a settings override to the parent's directory", () => {
		assert.equal(probe({ PI_CODING_AGENT_DIR: parent, PI_SUBAGENT_BASE_AGENT_DIR: "" }, pin(`{ PI_SUBAGENT_BASE_AGENT_DIR: "" }`)), parent);
	});

	it("leaves a child with a settings override on its own directory", () => {
		assert.equal(
			probe({ PI_CODING_AGENT_DIR: parent, PI_SUBAGENT_BASE_AGENT_DIR: "" }, pin(`{ PI_CODING_AGENT_DIR: ${JSON.stringify(overlay)}, PI_SUBAGENT_BASE_AGENT_DIR: ${JSON.stringify(parent)} }`)),
			overlay,
		);
	});

	it("keeps run state and grandchildren on the real directory inside an overridden child", () => {
		const inChild = { PI_CODING_AGENT_DIR: overlay, PI_SUBAGENT_BASE_AGENT_DIR: parent };
		assert.equal(probe(inChild, "storage.RUN_STATE_ROOT_DIR"), path.join(parent, "pi-cohort"));
		assert.equal(probe(inChild, pin(`{ PI_SUBAGENT_BASE_AGENT_DIR: "" }`)), parent);
	});
});

let tempDir = "";
let agentDir = "";
let cwd = "";
let oldAgentDir: string | undefined;

function writeFile(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf-8");
}

function readText(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	assert.ok(first);
	assert.equal(first.type, "text");
	assert.equal(typeof first.text, "string");
	return first.text;
}

describe("PI_CODING_AGENT_DIR runtime paths", () => {
	beforeEach(() => {
		oldAgentDir = process.env.PI_CODING_AGENT_DIR;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-coding-agent-dir-"));
		agentDir = path.join(tempDir, "agent");
		cwd = path.join(tempDir, "workspace");
		fs.mkdirSync(cwd, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
		clearSkillCache();
	});

	afterEach(() => {
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		clearSkillCache();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("resolves the agent dir dynamically and loads extension config from it", () => {
		assert.equal(getAgentDir(), agentDir);

		process.env.PI_CODING_AGENT_DIR = "~";
		assert.equal(getAgentDir(), os.homedir());

		process.env.PI_CODING_AGENT_DIR = "~/custom-agent-dir";
		assert.equal(getAgentDir(), path.join(os.homedir(), "custom-agent-dir"));

		delete process.env.PI_CODING_AGENT_DIR;
		assert.equal(getAgentDir(), path.join(os.homedir(), ".pi", "agent"));

		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ subagents: {
			asyncByDefault: true, parallel: { maxTasks: 2, concurrency: 1 }, worktreeSetupHook: "profile-hook",
		} }));
		writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subagents: {
			asyncByDefault: false, parallel: { maxTasks: 3 }, worktreeSetupHook: "project-hook",
		} }));
		assert.deepEqual(resolveExtensionConfig(cwd), {
			asyncByDefault: false, parallel: { maxTasks: 3 }, worktreeSetupHook: "project-hook",
		});
	});

	it("discovers user agents, chains, and settings under the configured agent dir", () => {
		const settingsPath = path.join(agentDir, "settings.json");
		writeFile(path.join(agentDir, "agents", "env-agent.md"), `---
name: env-agent
description: Env agent
---

Use env agent.
`);
		writeFile(path.join(agentDir, "chains", "env-chain.chain.md"), `---
name: env-chain
description: Env chain
---

## env-agent

Inspect env.
`);
		writeFile(settingsPath, JSON.stringify({
			subagents: {
				agentOverrides: {
					worker: { systemPrompt: "Use env-rooted settings." },
				},
			},
		}, null, 2));

		const discovered = discoverAgentsAll(cwd);
		assert.equal(discovered.userDir, path.join(agentDir, "agents"));
		assert.equal(discovered.userChainDir, path.join(agentDir, "chains"));
		assert.equal(discovered.userSettingsPath, settingsPath);
		assert.ok(discovered.user.find((agent) => agent.name === "env-agent" && agent.filePath === path.join(agentDir, "agents", "env-agent.md")));
		assert.ok(discovered.chains.find((chain) => chain.name === "env-chain" && chain.filePath === path.join(agentDir, "chains", "env-chain.chain.md")));

		const worker = discovered.builtin.find((agent) => agent.name === "worker");
		assert.equal(worker?.systemPrompt, "Use env-rooted settings.");
		assert.equal(worker?.override?.path, settingsPath);
		assert.equal(worker?.override?.scope, "user");

		const createdName = "created-env-agent";
		const created = handleCreate(
			{ config: { name: createdName, description: "Created in env dir", scope: "user" } },
			{ cwd, modelRegistry: { getAll: () => [], getAvailable: () => [] } },
		);
		assert.equal(created.isError, false, readText(created));
		assert.equal(fs.existsSync(path.join(agentDir, "agents", `${createdName}.md`)), true);
	});

	it("reads agent/chain roots flat: skips SKILL.md and any nested subdirectory", () => {
		writeFile(path.join(agentDir, "agents", "real-agent.md"), `---
name: real-agent
description: A real agent persona
---

Real agent.
`);
		// SKILL.md carries name+description frontmatter and must never load as an agent,
		// even if it sits at the top level of an agent root.
		writeFile(path.join(agentDir, "agents", "SKILL.md"), `---
name: top-level-skill
description: Top-level skill manifest
---

Skill content.
`);
		// Nested files are never scanned (flat reads only): skills/ packages and any
		// other subdirectory are ignored for both agents and chains.
		writeFile(path.join(agentDir, "agents", "skills", "deploy", "SKILL.md"), `---
name: deploy
description: Deploy skill
---

Deploy skill content.
`);
		writeFile(path.join(agentDir, "agents", "nested", "buried-agent.md"), `---
name: buried-agent
description: Nested persona
---

Nested.
`);
		writeFile(path.join(agentDir, "chains", "nested", "sneaky.chain.md"), `---
name: sneaky
description: Should not load
---

## real-agent

Nope.
`);

		const discovered = discoverAgentsAll(cwd);
		assert.ok(discovered.user.find((agent) => agent.name === "real-agent"), "top-level agent should load");
		assert.equal(discovered.user.find((agent) => agent.name === "top-level-skill"), undefined, "SKILL.md must not load as an agent");
		assert.equal(discovered.user.find((agent) => agent.name === "deploy"), undefined, "SKILL.md under skills/ must not load");
		assert.equal(discovered.user.find((agent) => agent.name === "buried-agent"), undefined, "nested *.md must not load as an agent");
		assert.equal(discovered.chains.find((chain) => chain.name === "sneaky"), undefined, "nested chains must not load");
	});

	it("resolves agent precedence: repo/.pi/agents > repo/.agents > PI_CODING_AGENT_DIR/agents", () => {
		const makeAgent = (where: string) => `---
name: shared
description: Shared persona
---

Defined in ${where}.
`;
		writeFile(path.join(agentDir, "agents", "shared.md"), makeAgent("user"));
		// Writing cwd/.agents/ makes cwd a project root (findNearestProjectRoot marker).
		writeFile(path.join(cwd, ".agents", "shared.md"), makeAgent("project-legacy"));

		const userWins = discoverAgents(cwd, "both");
		assert.match(userWins.agents.find((a) => a.name === "shared")?.systemPrompt ?? "", /project-legacy/, ".agents overrides the user root");

		writeFile(path.join(cwd, ".pi", "agents", "shared.md"), makeAgent("project-preferred"));
		const preferredWins = discoverAgents(cwd, "both");
		assert.match(preferredWins.agents.find((a) => a.name === "shared")?.systemPrompt ?? "", /project-preferred/, ".pi/agents is highest priority");
	});

	it("resolves user skills, settings skills, and package skills from the configured agent dir", () => {
		writeFile(path.join(agentDir, "skills", "env-skill", "SKILL.md"), `---
description: Env skill
---
Env skill content.
`);
		writeFile(path.join(agentDir, "settings-skill.md"), `---
description: Settings skill
---
Settings skill content.
`);
		const packageRoot = path.join(agentDir, "packages", "env-package");
		writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "env-package", pi: { skills: ["./skills/package-skill.md"] } }, null, 2));
		writeFile(path.join(packageRoot, "skills", "package-skill.md"), `---
description: Package skill
---
Package skill content.
`);
		writeFile(path.join(agentDir, "settings.json"), JSON.stringify({
			skills: ["./settings-skill.md"],
			packages: ["file:./packages/env-package"],
		}, null, 2));

		clearSkillCache();
		assert.deepEqual(resolveSkillPath("env-skill", cwd), { path: path.join(agentDir, "skills", "env-skill", "SKILL.md"), source: "user" });
		assert.deepEqual(resolveSkillPath("settings-skill", cwd), { path: path.join(agentDir, "settings-skill.md"), source: "user-settings" });
		assert.deepEqual(resolveSkillPath("package-skill", cwd), { path: path.join(packageRoot, "skills", "package-skill.md"), source: "user-package" });

		const available = discoverAvailableSkills(cwd);
		assert.ok(available.find((skill) => skill.name === "env-skill" && skill.source === "user"));
		assert.ok(available.find((skill) => skill.name === "settings-skill" && skill.source === "user-settings"));
		assert.ok(available.find((skill) => skill.name === "package-skill" && skill.source === "user-package"));
	});

	it("records run history and cleans session artifacts under the configured agent dir", () => {
		recordRun("env-agent", "Inspect", 0, 42);
		const historyPath = path.join(agentDir, "run-history.jsonl");
		assert.equal(fs.existsSync(historyPath), true);
		const history = loadRunsForAgent("env-agent");
		assert.equal(history.length, 1);
		assert.equal(history[0]?.task, "Inspect");
		assert.equal(history[0]?.status, "ok");

		const artifactPath = path.join(agentDir, "sessions", "session-1", "subagent-artifacts", "old_output.md");
		writeFile(artifactPath, "old output");
		const oldTime = new Date(Date.now() - 60_000);
		fs.utimesSync(artifactPath, oldTime, oldTime);

		cleanupAllArtifactDirs(0);
		assert.equal(fs.existsSync(artifactPath), false);
	});

});
