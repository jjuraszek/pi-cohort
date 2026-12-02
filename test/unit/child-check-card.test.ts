import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type CustomEntry, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ChildCheckEntry, SubagentState } from "../../src/shared/types.ts";
import { registerChildCheck } from "../../src/slash/child-check.ts";
import { renderChildCheck } from "../../src/tui/child-check-card.ts";
import { makeParentSessionCtx } from "../support/helpers.ts";

initTheme("dark", false);
const child = {
	id: "abcdef-full", idPrefix: "abcdef-full", agent: "**scout**", mode: "foreground" as const, state: "running",
	tool: "bash", toolRunningMs: 1200, idleMs: 100, task: "# inspect\u001b[2J *this*", notes: [],
	output: ["1", "2", "# literal", "    still literal", "**five**\u0007"], recentOutput: ["earlier"], recentTools: ["read plan"],
	label: "Progressing" as const, text: "# literal model text\n>     still not code\u001b[2J",
};
const entry = { type: "custom" as const, id: "entry", parentId: null, timestamp: new Date(0).toISOString(), customType: "pi-cohort:child-check:v1",
	data: { checkedAt: 0, children: [child] } };
const theme = { fg: (_: string, value: string) => value } as Theme;
function draw(data: CustomEntry<ChildCheckEntry> = entry, expanded = false) {
	return renderChildCheck(data, { expanded, keyText: () => "", keyHint: () => "" }, theme)!.render(80);
}

it("redraws a saved child check from JSON without live state or terminal controls", () => {
	const checkedAt = new Date(entry.data.checkedAt);
	const checkTime = `Checked on ${checkedAt.toLocaleDateString()} at ${checkedAt.toLocaleTimeString()}.`;
	for (const expanded of [false, true]) {
		const lines = draw(entry, expanded);
		assert.deepEqual(draw(JSON.parse(JSON.stringify(entry)), expanded), lines);
		assert.doesNotMatch(lines.join("\n"), /\x1b\[2J|\x07/);
		const text = lines.map(s => stripVTControlCharacters(s).trimEnd()).join("\n");
		assert.ok(text.includes(checkTime), text);
		assert.match(text, /^\*\*scout\*\* abcdef-full$/m);
		assert.match(text, /^Observed$[\s\S]*foreground child, running[\s\S]*bash[\s\S]*1\.2s[\s\S]*100ms before the check/im);
		assert.match(text, /# literal\n    still literal\n\*\*five\*\*/);
		if (expanded) assert.match(text, /Observed[\s\S]*recently printed this\.\nearlier[\s\S]*bash call had printed this so far\.\n1/);
		assert.match(text, /^Assessment$[\s\S]*Progressing\.[\s\S]*# literal model text\n>     still not code/m);
		assert.doesNotMatch(text, /```/);
		for (const line of ["1", "earlier", "read plan", "# inspect *this*"]) assert.equal(text.split("\n").includes(line), expanded);
		assert.equal(/expand.*rest/i.test(text), !expanded);
	}
});

it("saves and draws a Markdown-like model reply as literal prose", async (t) => {
	const reply = ["Progressing", "```", "Backtick body.", "```", "~~~", "Tilde body.", "~~~",
		"> ```", "> Quoted body.", "> ```", "", ">     Indented body.", "", "# Heading-like text"].join("\n");
	const prose = ["Backtick body.", "Tilde body.", "> Quoted body.", "", ">     Indented body.", "", "# Heading-like text"];
	const session = makeParentSessionCtx(process.cwd(), "test", "current");
	const ctx = { ...session, ui: { setStatus() {} }, modelRegistry: {
		complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: reply }] }),
	} };
	const state = {
		currentSessionId: session.sessionManager.getSessionId(), asyncJobs: new Map(),
		foregroundControls: new Map([["run", { runId: "run", mode: "single", children: new Map([[child.id, {
			agent: child.agent, state: child.state, backend: "native", progress: {
				task: child.task, currentTool: child.tool, inFlightOutput: { lines: child.output, cut: false, partial: false },
			},
		}]]) }]]),
	};
	const registerCommand = t.mock.fn<ExtensionAPI["registerCommand"]>();
	const appendEntry = t.mock.fn<(type: string, data: ChildCheckEntry) => void>();
	registerChildCheck({ registerCommand, appendEntry } as unknown as ExtensionAPI, state as SubagentState, () => 0);
	const [, command] = registerCommand.mock.calls[0].arguments;
	await command.handler(child.id, ctx as unknown as ExtensionCommandContext);
	const [customType, data] = appendEntry.mock.calls[0].arguments;
	assert.equal(data.children[0].text, prose.join("\n"));

	const lines = draw({ ...entry, customType, data }, true);
	const assessment = lines.findIndex(line => stripVTControlCharacters(line).trimEnd() === "Assessment");
	assert.ok(assessment >= 0, lines.join("\n"));
	assert.deepEqual(lines.slice(assessment + 2), prose);
	assert.match(lines.join("\n"), /^# literal\n    still literal\n\*\*five\*\*$/m);
	assert.ok(lines.includes("# inspect *this*"), lines.join("\n"));
});

it("fits wide output to a narrow card and restores it when the card widens", () => {
	const wide = "\u754c";
	const agent = "\u5c71", answer = "\u6d77";
	const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
	const styledTheme = { fg: (_: string, text: string) => dim(text) } as Theme;
	const data = { ...entry, data: { ...entry.data, question: "Status", children: [{ ...child, agent, text: answer, recentOutput: [], output: [wide] }] } };
	for (const expanded of [false, true]) {
		const card = renderChildCheck(data, { expanded, keyText: () => "", keyHint: () => "" }, styledTheme)!;
		for (const width of [1, 0, 2]) {
			const lines = card.render(width);
			assert.ok(lines.every(line => visibleWidth(line) <= width), `row exceeds ${width} cells (expanded: ${expanded})`);
			const plain = lines.map(stripVTControlCharacters);
			if (width === 1) assert.equal(plain.filter(line => line === "?").length, 3);
			if (width === 2) {
				assert.ok(plain.includes(agent));
				assert.ok(lines.includes(answer));
				assert.ok(lines.includes(dim(wide)));
			}
		}
	}
});

it("caps the fallback preview at three wrapped rows and keeps a failed question under Answer", () => {
	const rows = [...Array(100).fill("x".repeat(78) + "\u754c"), "y".repeat(78) + "  ", " ".repeat(80), " end  "];
	const output = rows.join("");
	const data = { ...entry, data: { ...entry.data, question: "# Is it running?", children: [{ ...child, recentOutput: [output], output: [], error: "No model is selected." }] } };
	for (const expanded of [false, true]) {
		const lines = draw(data, expanded).map(stripVTControlCharacters);
		const start = lines.findIndex(line => line.includes("The child had recently printed this.")) + 1;
		const expected = expanded ? rows : rows.slice(-3);
		const preview = lines.slice(start, start + expected.length);
		assert.equal(preview.join(""), expanded ? output : expected.join(""));
		assert.deepEqual(preview, expected);
		assert.equal(lines.some(line => line.includes("Expand to see the rest of the output.")), !expanded);
		const text = lines.map(s => s.trimEnd()).join("\n");
		assert.match(text, /Observed[\s\S]*Question\n[\s\S]*# Is it running\?[\s\S]*Answer\n[\s\S]*No model is selected\./);
		assert.doesNotMatch(text, /Assessment|Progressing/);
	}
});
