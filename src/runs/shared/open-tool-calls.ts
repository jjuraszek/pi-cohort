import type { AgentProgress } from "../../shared/types.ts";
import { extractTextFromContent, extractToolArgsPreview } from "../../shared/utils.ts";
import { resolveCurrentPath } from "./long-running-guard.ts";

type ToolFields = Pick<AgentProgress, "currentToolCallId" | "currentTool" | "currentToolStartedAt" | "currentToolArgs" | "currentPath">;
type PartialResult = { content?: unknown; details?: { truncation?: { truncated?: boolean } } };

export function retainedOutput(name: string, result?: PartialResult): NonNullable<AgentProgress["inFlightOutput"]> {
	const text = extractTextFromContent(result?.content);
	const lines = text ? text.slice(-8000).split(/\r\n|\r|\n/) : [];
	const partial = name !== "bash";
	const cut = (!partial && result?.details?.truncation?.truncated === true) || text.length > 8000 || lines.length > 50;
	return { lines: lines.slice(-50), cut, partial };
}

interface Call {
	id?: string;
	name: string;
	args: string;
	path?: string;
	startedAt: number;
	updateOrder: number;
	output?: ReturnType<typeof retainedOutput>;
}

export class OpenToolCalls {
	private calls = new Map<string | undefined, Call>();
	private order = 0;

	start(id: string | undefined, name: string, args: Record<string, unknown>, startedAt: number): Call {
		const call = { id, name, args: extractToolArgsPreview(args), path: resolveCurrentPath(name, args), startedAt, updateOrder: 0 };
		this.calls.set(id, call);
		return call;
	}

	update(id: string | undefined, result?: PartialResult): void {
		const call = this.calls.get(id);
		if (!call) return;
		call.updateOrder = ++this.order;
		if (result) call.output = retainedOutput(call.name, result);
	}

	end(id: string | undefined): Call | undefined {
		const call = this.calls.get(id);
		this.calls.delete(id);
		return call;
	}

	selected(): Call | undefined {
		let selected: Call | undefined;
		for (const call of this.calls.values()) if (!selected || call.updateOrder >= selected.updateOrder) selected = call;
		return selected;
	}

	publish(target: ToolFields): Call | undefined {
		const call = this.selected();
		target.currentToolCallId = call?.id;
		target.currentTool = call?.name;
		target.currentToolStartedAt = call?.startedAt;
		target.currentToolArgs = call?.args;
		target.currentPath = call?.path;
		return call;
	}
}
