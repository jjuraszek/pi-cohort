import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CURRENT_SESSION_VERSION as piVersion, migrateSessionEntries, type FileEntry } from "@earendil-works/pi-coding-agent";
import * as runner from "../../src/runs/background/subagent-runner.ts";
import { createMockPi, createTempDir, removeTempDir } from "../support/helpers.ts";

for (const version of [undefined, 1, 2, 3]) {
	test(`session migration matches Pi for ${version === undefined ? "unversioned sessions" : `v${version}`}`, () => {
		assert.equal(runner.CURRENT_SESSION_VERSION, piVersion);
		const legacy = (version ?? 1) < 2;
		const original = [
			{ type: "session", id: "session", version },
			{ type: "message", message: { role: "hookMessage" }, ...(!legacy && { id: "saved", parentId: null }) },
			{ type: "compaction", ...(legacy ? { firstKeptEntryIndex: 1 } : { id: "next", parentId: "saved", firstKeptEntryId: "saved" }) },
		] as FileEntry[];
		const actual = structuredClone(original);
		runner.migrateSessionEntriesV1ToV3(actual);
		const repeat = structuredClone(original);
		runner.migrateSessionEntriesV1ToV3(repeat);
		assert.deepEqual(actual, repeat);
		migrateSessionEntries(original);
		if (legacy) {
			assert.notEqual(actual[1].id, actual[2].id);
			// Compare the tree, not Pi's random identifiers.
			const ids = new Map(original.slice(1).map((entry, i) => [entry.id, actual[i + 1].id]));
			for (const entry of original) {
				if (entry.type === "session") continue;
				entry.id = ids.get(entry.id)!;
				if (entry.parentId !== null) entry.parentId = ids.get(entry.parentId)!;
				if (entry.type === "compaction") entry.firstKeptEntryId = ids.get(entry.firstKeptEntryId)!;
			}
		}
		assert.deepEqual(actual, original);
	});
}

for (const kind of ["node", "bun-binary"] as const) {
	test(`HTML export passes literal arguments to the pinned ${kind} runtime`, async t => {
		const mock = createMockPi();
		mock.install();
		t.after(() => mock.uninstall());
		const runtime = kind === "node" ? mock.runtime : { kind, execPath: process.execPath };
		const file = path.join(mock.dir, "session & one.jsonl");
		const output = path.join(mock.dir, "session & one.html");
		const result = await runner.exportSessionHtml(file, mock.dir, runtime, {
			execFile(command, args, options, callback) {
				assert.equal(command, kind === "node" ? mock.runtime.nodeExecPath : process.execPath);
				assert.deepEqual(args, [...(kind === "node" ? [mock.runtime.piEntryPath] : []), "--export", file, output]);
				assert.ok(options.timeout > 0 && options.timeout <= 30_000);
				assert.ok(!options.shell);
				fs.writeFileSync(output, "<html></html>");
				callback(null, "", "");
			},
		});
		assert.equal(result, output);
	});
}

for (const [failure, reason] of [
	[{ code: 19 }, /exit 19/],
	[{ killed: true, signal: "SIGKILL" }, /SIGKILL/],
	[null, /missing.*html/i],
] as const) {
	test(`HTML export reports ${reason} with trimmed stderr`, async t => {
		const dir = createTempDir();
		t.after(() => removeTempDir(dir));
		await assert.rejects(runner.exportSessionHtml("session.jsonl", dir, { kind: "bun-binary", execPath: process.execPath }, {
			execFile(_command, _args, _options, callback) {
				callback(failure && Object.assign(new Error("export failed"), failure), "", "  export diagnostic\n");
			},
		}), (error: Error) => {
			assert.match(error.message, reason);
			assert.match(error.message, /: export diagnostic$/);
			return true;
		});
	});
}
