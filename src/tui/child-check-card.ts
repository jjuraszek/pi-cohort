import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, type EntryRenderer } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatChildObservations } from "../shared/formatters.ts";
import type { ChildCheckEntry } from "../shared/types.ts";

function clean(value: string): string {
	return stripVTControlCharacters(value.replace(/\r\n?/g, "\n")).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

// Keep interpolated values inside the card's Markdown paragraph or heading.
function inline(value: string): string {
	return clean(value).replace(/\n/g, "\\n").replace(/[!-/:-@\[-`{-~]/g, "\\$&");
}

export const renderChildCheck: EntryRenderer<ChildCheckEntry> = (entry, { expanded }, theme) => {
	const data = entry.data;
	if (!data) return undefined;
	const card = new Container();
	const mdTheme = getMarkdownTheme();
	const markdown = (source: string) => card.addChild(new Markdown(source, 0, 0, mdTheme));
	const section = (name: string) => {
		card.addChild(new Spacer(1));
		markdown(`## ${name}`);
	};
	const literal = (value: string, dim = true) => {
		const text = clean(value);
		card.addChild({ invalidate() {}, render: width => wrapTextWithAnsi(text, width).map(line => dim ? theme.fg("dim", line) : line) });
	};
	for (const [index, child] of data.children.entries()) {
		if (index) card.addChild(new Spacer(1));
		markdown(`# ${inline(child.agent)} ${inline(child.idPrefix)}`);
		section("Observed");
		const tool = inline(child.tool ?? "");
		markdown(inline(formatChildObservations(child, data.checkedAt)));
		for (const [lines, introduction] of [
			[child.recentOutput, "The child had recently printed this."],
			[child.output, `The ${tool} call had printed this so far.`],
		] as const) {
			if (!lines.length || (!expanded && lines === child.recentOutput && child.output.length)) continue;
			markdown(introduction);
			if (expanded) literal(lines.join("\n"));
			else {
				const tail = clean(lines.slice(-3).join("\n"));
				const hidden = lines.length > 3 || (lines === child.output && child.recentOutput.length > 0);
				const hint = new Markdown("Expand to see the rest of the output.", 0, 0, mdTheme);
				card.addChild({ invalidate: () => hint.invalidate(), render(width) {
					const wrapped = wrapTextWithAnsi(tail, width);
					return [...wrapped.slice(-3).map(line => theme.fg("dim", line)), ...(hidden || wrapped.length > 3 ? hint.render(width) : [])];
				} });
			}
		}
		if (expanded) {
			section("Task");
			literal(child.task ?? "The task was not recorded.");
			section("Recent tool calls");
			literal(child.recentTools.join("\n") || "No recent tool calls were recorded.");
		}
		if (data.question) {
			section("Question");
			literal(data.question);
			section("Answer");
		} else {
			section("Assessment");
			if (!child.error && child.label) markdown(`**${inline(child.label)}.**`);
		}
		literal(child.error ?? child.text ?? "", false);
	}
	return card;
};
