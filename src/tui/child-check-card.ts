import { getMarkdownTheme, type EntryRenderer } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatChildObservations, stripTerminalControls } from "../shared/formatters.ts";
import type { ChildCheckEntry } from "../shared/types.ts";

// Keep interpolated values inside the card's Markdown paragraph or heading.
function inline(value: string): string {
	return stripTerminalControls(value).replace(/\n/g, "\\n").replace(/[!-/:-@\[-`{-~]/g, "\\$&");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function wrapLiteral(text: string, width: number): string[] {
	const rows: string[] = [];
	for (const line of text.split("\n")) {
		let row = "";
		let columns = 0;
		for (const { segment } of graphemes.segment(line)) {
			const cells = Math.min(visibleWidth(segment), width);
			if (columns + cells > width) {
				rows.push(row);
				row = "";
				columns = 0;
			}
			row += segment;
			columns += cells;
		}
		rows.push(row);
	}
	return rows;
}

class ChildCheckCard extends Container {
	render(width: number): string[] {
		if (width <= 0) return [];
		// The children already wrap; a grapheme wider than the card occupies its own row.
		return super.render(width).map(line => visibleWidth(line) > width ? "?" : line);
	}
}

export const renderChildCheck: EntryRenderer<ChildCheckEntry> = (entry, { expanded }, theme) => {
	const data = entry.data;
	if (!data) return undefined;
	const card = new ChildCheckCard();
	const mdTheme = getMarkdownTheme();
	const markdown = (source: string) => card.addChild(new Markdown(source, 0, 0, mdTheme));
	const section = (name: string) => {
		card.addChild(new Spacer(1));
		markdown(`## ${name}`);
	};
	const literal = (value: string) => {
		const text = stripTerminalControls(value);
		card.addChild({ invalidate() {}, render: width => wrapLiteral(text, width).map(line => theme.fg("dim", line)) });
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
				const tail = stripTerminalControls(lines.slice(-3).join("\n"));
				const hidden = lines.length > 3 || (lines === child.output && child.recentOutput.length > 0);
				const hint = new Markdown("Expand to see the rest of the output.", 0, 0, mdTheme);
				card.addChild({ invalidate: () => hint.invalidate(), render(width) {
					const wrapped = wrapLiteral(tail, width);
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
		const prose = stripTerminalControls(child.error ?? child.text ?? "");
		card.addChild({ invalidate() {}, render: width => wrapTextWithAnsi(prose, width) });
	}
	return card;
};
