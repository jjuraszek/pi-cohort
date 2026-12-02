import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { renderChildCheck } from "../../src/tui/child-check-card.ts";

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
function draw(data = entry, expanded = false) {
	return renderChildCheck(data, { expanded, keyText: () => "", keyHint: () => "" }, theme)!.render(80);
}

it("redraws a saved child check from JSON without live state or terminal controls", () => {
	for (const expanded of [false, true]) {
		const lines = draw(entry, expanded);
		assert.deepEqual(draw(JSON.parse(JSON.stringify(entry)), expanded), lines);
		assert.doesNotMatch(lines.join("\n"), /\x1b\[2J|\x07/);
		const text = lines.map(s => stripVTControlCharacters(s).trimEnd()).join("\n");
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

it("caps the fallback preview at three wrapped rows and keeps a failed question under Answer", () => {
	const data = { ...entry, data: { ...entry.data, question: "# Is it running?", children: [{ ...child, recentOutput: ["x".repeat(8000)], output: [], error: "No model is selected." }] } };
	for (const expanded of [false, true]) {
		const text = draw(data, expanded).map(s => stripVTControlCharacters(s).trimEnd()).join("\n");
		assert.equal(text.split("\n").filter(line => /^x+$/.test(line)).length, expanded ? 100 : 3);
		assert.match(text, /Observed[\s\S]*Question\n[\s\S]*# Is it running\?[\s\S]*Answer\n[\s\S]*No model is selected\./);
		assert.doesNotMatch(text, /Assessment|Progressing/);
	}
});
