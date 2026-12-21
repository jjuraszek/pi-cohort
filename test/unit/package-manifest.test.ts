import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const sourceImportPattern = /from\s+["'](@earendil-works\/[^"']+)["']|import\s+["'](@earendil-works\/[^"']+)["']/g;
const oldPiScopePattern = /@mariozechner\/pi-/;
const piPackageJsonSubpathPattern = /@earendil-works\/pi-[^"']+\/package\.json/;
const cjsPiPackageResolutionPattern = /require(?:\.resolve)?\(\s*["']@earendil-works\/pi-/;

function collectTsFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectTsFiles(entryPath).forEach((file) => files.push(file));
		} else if (entry.name.endsWith(".ts")) {
			files.push(entryPath);
		}
	}
	return files;
}

test("direct @earendil-works runtime imports are declared for CI installs", () => {
	const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
	const declared = new Set([
		...Object.keys(packageJson.dependencies ?? {}),
		...Object.keys(packageJson.devDependencies ?? {}),
	]);
	const imported = new Set<string>();

	for (const file of [...collectTsFiles(path.join(projectRoot, "src")), ...collectTsFiles(path.join(projectRoot, "test"))]) {
		const source = fs.readFileSync(file, "utf-8");
		for (const match of source.matchAll(sourceImportPattern)) {
			imported.add(match[1] ?? match[2]!);
		}
	}

	const missing = [...imported].filter((specifier) => !declared.has(specifier)).sort();
	assert.deepEqual(missing, []);
});

test("old pi package scope is not used by source or tests", () => {
	for (const file of [...collectTsFiles(path.join(projectRoot, "src")), ...collectTsFiles(path.join(projectRoot, "test"))]) {
		const source = fs.readFileSync(file, "utf-8");
		assert.equal(oldPiScopePattern.test(source), false, file);
	}
});

test("Pi package resolution stays export-map safe", () => {
	for (const file of [...collectTsFiles(path.join(projectRoot, "src")), ...collectTsFiles(path.join(projectRoot, "test"))]) {
		const source = fs.readFileSync(file, "utf-8");
		assert.equal(piPackageJsonSubpathPattern.test(source), false, `${file} should not resolve unexported package.json subpaths`);
		assert.equal(cjsPiPackageResolutionPattern.test(source), false, `${file} should not use CommonJS resolution for ESM-only Pi packages`);
	}
});

test("the Pi floor, compiled-against devDependencies, and lockfile agree on 1.5.0", () => {
	const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
	const piPackages = [
		"@earendil-works/pi-agent-core",
		"@earendil-works/pi-ai",
		"@earendil-works/pi-coding-agent",
		"@earendil-works/pi-tui",
	];

	assert.equal(packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"], ">=1.5.0");
	const packageLock = JSON.parse(fs.readFileSync(path.join(projectRoot, "package-lock.json"), "utf-8"));
	assert.deepEqual(packageLock.packages[""].peerDependencies, packageJson.peerDependencies);
	assert.deepEqual(packageLock.packages[""].devDependencies, packageJson.devDependencies);
	for (const packageName of piPackages) {
		assert.equal(packageJson.devDependencies?.[packageName], "^1.5.0");
		assert.equal(packageLock.packages[`node_modules/${packageName}`]?.version, "1.5.0");
	}
});

test("both hosts install the detached validator and backend loader from the locked dependencies", () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
	const { packages } = JSON.parse(fs.readFileSync(path.join(projectRoot, "package-lock.json"), "utf8"));
	assert.deepEqual(manifest.engines, { node: ">=20", bun: ">=1.4.3" });
	assert.deepEqual(packages[""].engines, manifest.engines);
	assert.deepEqual(packages[""].dependencies, manifest.dependencies);
	assert.deepEqual(packages[""].peerDependenciesMeta, manifest.peerDependenciesMeta);
	for (const [name, range] of Object.entries({ ajv: "^8.17.1", "ajv-formats": "^3.0.1", "ajv-draft-04": "^1.0.0", jiti: "^2.7.0" })) {
		assert.equal(manifest.dependencies[name], range);
		assert.ok(packages[`node_modules/${name}`].version);
		assert.ok(!packages[`node_modules/${name}`].dev);
	}
});

test("typebox is a host-provided peer, never a runtime dependency", () => {
	const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
	assert.equal(packageJson.peerDependencies?.typebox, "*");
	assert.equal(packageJson.peerDependenciesMeta?.typebox?.optional, true);
	assert.equal(packageJson.dependencies?.typebox, undefined);
});
