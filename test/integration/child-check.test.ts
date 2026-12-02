import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";
import { registerSlashCommands } from "../../src/slash/slash-commands.ts";
import { makeParentSessionCtx } from "../support/helpers.ts";

it("bare /child-check notifies without calling the model or saving a card in an empty session", async (t) => {
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const appendEntry = t.mock.fn();
	const pi = {
		registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
		appendEntry,
	};
	const session = makeParentSessionCtx(process.cwd(), "test", "current");
	const state = {
		baseCwd: session.cwd, currentSessionId: session.sessionManager.getSessionId(),
		foregroundControls: new Map(), asyncJobs: new Map(), retainedNestedRoutes: new Map(),
	};
	registerSlashCommands(pi as ExtensionAPI, state as SubagentState);
	const check = commands.get("child-check");
	assert.ok(check, "register /child-check");
	const notices: string[] = [];
	const complete = t.mock.fn();
	const ctx = {
		...session, hasUI: true,
		ui: { notify: (message: string) => notices.push(message), setStatus() {} },
		modelRegistry: { ...session.modelRegistry, complete },
	};
	await check.handler("", ctx as Parameters<typeof check.handler>[1]);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /no inspectable .*child.*running/i);
	assert.equal(complete.mock.callCount(), 0);
	assert.equal(appendEntry.mock.callCount(), 0);
});
