import { splitKnownThinkingSuffix, type ModelInfo as AvailableModelInfo } from "../../shared/model-info.ts";
import type { Usage } from "../../shared/types.ts";

export type { AvailableModelInfo };

interface ModelAttemptSummary {
	model: string;
	success: boolean;
	exitCode?: number | null;
	error?: string;
	usage?: Usage;
}

export function splitThinkingSuffix(model: string): { baseModel: string; thinkingSuffix: string } {
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx === -1) return { baseModel: model, thinkingSuffix: "" };
	return {
		baseModel: model.substring(0, colonIdx),
		thinkingSuffix: model.substring(colonIdx),
	};
}

export function resolveModelCandidate(
	model: string | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
): string | undefined {
	if (!model) return undefined;
	if (model.includes("/")) return model;
	if (!availableModels || availableModels.length === 0) return model;

	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const matches = availableModels.filter((entry) => entry.id === baseModel);
	if (preferredProvider) {
		const preferredMatch = matches.find((entry) => entry.provider === preferredProvider);
		if (preferredMatch) return `${preferredMatch.fullId}${thinkingSuffix}`;
	}
	if (matches.length !== 1) return model;
	return `${matches[0]!.fullId}${thinkingSuffix}`;
}

export function buildModelCandidates(
	primaryModel: string | undefined,
	fallbackModels: string[] | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
): string[] {
	const seen = new Set<string>();
	const candidates: string[] = [];
	for (const raw of [primaryModel, ...(fallbackModels ?? [])]) {
		if (!raw) continue;
		const normalized = resolveModelCandidate(raw.trim(), availableModels, preferredProvider);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		candidates.push(normalized);
	}
	return candidates;
}

/** Providers the parent's registry knows but holds no credential for. A provider only a child's own extensions register is absent, so its models reach the child unchecked. */
export function listUncredentialedProviders(registry: {
	getAll(): Array<{ provider: string }>;
	getAvailable(): Array<{ provider: string }>;
}): string[] {
	const credentialed = new Set(registry.getAvailable().map((model) => model.provider));
	return [...new Set(registry.getAll().map((model) => model.provider))].filter((provider) => !credentialed.has(provider));
}

/** pi starts a child on a provider it has no credential for and waits on a request it cannot send, so such candidates never reach a child. Bare ids pass: pi resolves them itself. */
export function dropUncredentialedModels(
	candidates: string[],
	uncredentialedProviders: string[] | undefined,
	availableModels: AvailableModelInfo[] | undefined,
): { candidates: string[]; error?: string } {
	if (!uncredentialedProviders || uncredentialedProviders.length === 0) return { candidates };
	const uncredentialed = new Set(uncredentialedProviders.map((provider) => provider.toLowerCase()));
	const known = new Set(uncredentialed);
	for (const model of availableModels ?? []) known.add(model.provider.toLowerCase());
	const providers = [...known].sort((a, b) => b.length - a.length);
	const usable = candidates.filter((candidate) => {
		const id = splitKnownThinkingSuffix(candidate).baseModel.toLowerCase();
		const provider = providers.find((name) => id.startsWith(`${name}/`));
		return provider === undefined || !uncredentialed.has(provider)
			|| (availableModels ?? []).some((entry) => entry.id.toLowerCase() === id);
	});
	if (usable.length > 0 || candidates.length === 0) return { candidates: usable };
	const models = candidates.map((candidate) => splitKnownThinkingSuffix(candidate).baseModel);
	return {
		candidates: usable,
		error: models.length === 1
			? `Model ${models[0]} has no usable credential`
			: `Models ${models.join(", ")} have no usable credential`,
	};
}

const RETRYABLE_MODEL_FAILURE_PATTERNS = [
	/rate\s*limit/i,
	/too many requests/i,
	/\b429\b/,
	/quota/i,
	/billing/i,
	/credit/i,
	/auth(?:entication)?/i,
	/unauthori[sz]ed/i,
	/forbidden/i,
	/api key/i,
	/token expired/i,
	/invalid key/i,
	/provider.*unavailable/i,
	/model.*unavailable/i,
	/model.*disabled/i,
	/model.*not found/i,
	/unknown model/i,
	/overloaded/i,
	/service unavailable/i,
	/temporar(?:ily)? unavailable/i,
	/connection refused/i,
	/fetch failed/i,
	/network error/i,
	/socket hang up/i,
	/upstream/i,
	/timed? out/i,
	/timeout/i,
	/\b502\b/,
	/\b503\b/,
	/\b504\b/,
];

export function isRetryableModelFailure(error: string | undefined): boolean {
	if (!error) return false;
	return RETRYABLE_MODEL_FAILURE_PATTERNS.some((pattern) => pattern.test(error));
}

export function formatModelAttemptNote(attempt: ModelAttemptSummary, nextModel?: string): string {
	const failure = attempt.error?.trim() || `exit ${attempt.exitCode ?? 1}`;
	return nextModel
		? `[fallback] ${attempt.model} failed: ${failure}. Retrying with ${nextModel}.`
		: `[fallback] ${attempt.model} failed: ${failure}.`;
}
