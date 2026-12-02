import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildModelCandidates,
	dropUncredentialedModels,
	isRetryableModelFailure,
	listUncredentialedProviders,
	resolveModelCandidate,
} from "../../src/runs/shared/model-fallback.ts";

describe("model fallback helpers", () => {
	const availableModels = [
		{ provider: "openai", id: "gpt-5-mini", fullId: "openai/gpt-5-mini" },
		{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4" },
	];

	it("keeps explicit provider/model ids unchanged", () => {
		assert.equal(resolveModelCandidate("openai/gpt-5-mini", availableModels), "openai/gpt-5-mini");
	});

	it("resolves a bare id when there is exactly one registry match", () => {
		assert.equal(resolveModelCandidate("gpt-5-mini", availableModels), "openai/gpt-5-mini");
	});

	it("preserves thinking suffix when resolving a bare id", () => {
		assert.equal(resolveModelCandidate("gpt-5-mini:high", availableModels), "openai/gpt-5-mini:high");
	});

	it("leaves ambiguous bare ids untouched", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.equal(resolveModelCandidate("gpt-5-mini", ambiguous), "gpt-5-mini");
	});

	it("prefers the current provider when an ambiguous bare id exists there", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.equal(resolveModelCandidate("gpt-5-mini", ambiguous, "github-copilot"), "github-copilot/gpt-5-mini");
	});

	it("falls back to the unique registry match when the current provider does not offer the model", () => {
		assert.equal(resolveModelCandidate("claude-sonnet-4", availableModels, "github-copilot"), "anthropic/claude-sonnet-4");
	});

	it("builds a deduplicated ordered candidate list", () => {
		assert.deepEqual(
			buildModelCandidates("gpt-5-mini", ["openai/gpt-5-mini", "anthropic/claude-sonnet-4", "gpt-5-mini"], availableModels),
			["openai/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("applies the current provider preference to fallback candidates too", () => {
		const ambiguous = [
			...availableModels,
			{ provider: "github-copilot", id: "gpt-5-mini", fullId: "github-copilot/gpt-5-mini" },
		];
		assert.deepEqual(
			buildModelCandidates("gpt-5-mini", ["gpt-5-mini", "anthropic/claude-sonnet-4"], ambiguous, "github-copilot"),
			["github-copilot/gpt-5-mini", "anthropic/claude-sonnet-4"],
		);
	});

	it("lists providers the registry knows but holds no credential for", () => {
		const registry = {
			getAll: () => [{ provider: "anthropic" }, { provider: "openai-codex" }, { provider: "openai-codex" }],
			getAvailable: () => [{ provider: "anthropic" }],
		};
		assert.deepEqual(listUncredentialedProviders(registry), ["openai-codex"]);
	});

	it("fails a model whose provider has no credential", () => {
		for (const [provider, candidate, baseModel] of [
			["OpenAI-Codex", "openai-codex/gpt-6.2-sol:low", "openai-codex/gpt-6.2-sol"],
			["https://gateway.example/v1", "https://gateway.example/v1/model-x", "https://gateway.example/v1/model-x"],
		]) {
			assert.deepEqual(dropUncredentialedModels([candidate], [provider], availableModels), {
				candidates: [],
				error: `Model ${baseModel} has no usable credential`,
			});
		}
	});

	it("names every candidate when none has a credential", () => {
		assert.equal(
			dropUncredentialedModels(["openai-codex/gpt-6.2-sol", "google/gemini-3"], ["openai-codex", "google"], availableModels).error,
			"Models openai-codex/gpt-6.2-sol, google/gemini-3 have no usable credential",
		);
	});

	it("skips an uncredentialed candidate when a fallback has one", () => {
		assert.deepEqual(dropUncredentialedModels(["openai-codex/gpt-6.2-sol", "anthropic/claude-sonnet-4:high"], ["openai-codex"], availableModels), {
			candidates: ["anthropic/claude-sonnet-4:high"],
		});
	});

	it("leaves a provider the parent does not know to the child", () => {
		assert.deepEqual(dropUncredentialedModels(["child-only/model-x"], ["openai-codex"], availableModels), {
			candidates: ["child-only/model-x"],
		});
	});

	it("accepts a slashed id the registry serves from a credentialed provider", () => {
		for (const [candidate, uncredentialed, provider, id] of [
			["zai-org/GLM-5.1-FP8:high", "zai-org", "nebius", "zai-org/GLM-5.1-FP8"],
			["zai-org/glm-5.1-fp8:high", "zai-org", "nebius", "zai-org/GLM-5.1-FP8"],
			["acme/gateway/m", "acme", "acme/gateway", "m"],
		]) {
			const models = [...availableModels, { provider, id, fullId: `${provider}/${id}` }];
			assert.deepEqual(dropUncredentialedModels([candidate], [uncredentialed], models), { candidates: [candidate] });
		}
	});

	it("leaves bare ids to pi and checks nothing without uncredentialed providers", () => {
		assert.deepEqual(dropUncredentialedModels(["gpt-6.2-sol"], ["openai-codex"], availableModels), { candidates: ["gpt-6.2-sol"] });
		assert.deepEqual(dropUncredentialedModels(["openai-codex/gpt-6.2-sol"], [], availableModels), { candidates: ["openai-codex/gpt-6.2-sol"] });
		assert.deepEqual(dropUncredentialedModels(["openai-codex/gpt-6.2-sol"], undefined, availableModels), { candidates: ["openai-codex/gpt-6.2-sol"] });
	});

	it("detects retryable provider/model failures", () => {
		assert.equal(isRetryableModelFailure("rate limit exceeded for provider"), true);
		assert.equal(isRetryableModelFailure("model unavailable"), true);
		assert.equal(isRetryableModelFailure("authentication failed"), true);
	});

	it("does not treat ordinary task/tool failures as retryable model failures", () => {
		assert.equal(isRetryableModelFailure("bash failed (exit 1): command not found"), false);
		assert.equal(isRetryableModelFailure("read failed (exit 1): no such file or directory"), false);
		assert.equal(isRetryableModelFailure(undefined), false);
	});
});
