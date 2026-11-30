import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Model, normalizeContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { expect, test, vi } from "vitest";
import { coreInferenceProvider, createCoreInferenceFetch } from "../src/core/pioneer-core-inference.ts";

// SPEC-052: synthetic transport fixtures; never a provider call.
const config = {
	credential: "TEST_PROVIDER",
	endpoint: "https://provider.example/v1/chat/completions",
	purpose: "TEST synthetic chat",
	model: "TEST_model",
	maxTokens: 128,
};
const body = JSON.stringify({
	model: "TEST_model",
	messages: [{ role: "user", content: "TEST hello" }],
	max_tokens: 8,
	stream: true,
});
test("inference sends only a handle and payload through Core, discarding SDK authorization", async () => {
	const execute = vi.fn().mockResolvedValue({ requestId: "TEST", status: 200, body: "data: [DONE]\n\n" });
	const request = createCoreInferenceFetch(config, { execute });
	const result = await request(config.endpoint, {
		method: "POST",
		headers: { Authorization: "Bearer TEST_SDK_PLACEHOLDER" },
		body,
	});
	expect(result.status).toBe(200);
	expect(await result.text()).toBe("data: [DONE]\n\n");
	expect(execute).toHaveBeenCalledWith(
		{ credential: config.credential, purpose: config.purpose, method: "POST", url: config.endpoint, body },
		expect.any(AbortSignal),
	);
	expect(JSON.stringify(execute.mock.calls)).not.toContain("TEST_SDK_PLACEHOLDER");
});
test("a denied inference call is not retried through Core even if the SDK retries fetch", async () => {
	const execute = vi.fn().mockRejectedValue(new Error("TEST_PRIVATE_DETAIL"));
	const request = createCoreInferenceFetch(config, { execute });
	const first = await request(config.endpoint, { method: "POST", body });
	expect(first.status).toBe(400);
	expect(await first.text()).not.toContain("TEST_PRIVATE_DETAIL");
	const second = await request(config.endpoint, { method: "POST", body });
	expect(second.status).toBe(400);
	expect(execute).toHaveBeenCalledTimes(1);
});
test("rejects another endpoint, model, method or token budget before protected execution", async () => {
	const execute = vi.fn();
	for (const [url, init] of [
		["https://other.example/v1/chat/completions", { method: "POST", body }],
		[config.endpoint, { method: "GET" }],
		[config.endpoint, { method: "POST", body: JSON.stringify({ model: "OTHER", max_tokens: 8 }) }],
		[config.endpoint, { method: "POST", body: JSON.stringify({ model: config.model, max_tokens: 129 }) }],
	] as const) {
		const result = await createCoreInferenceFetch(config, { execute })(url, init);
		expect(result.status).toBe(400);
	}
	expect(execute).not.toHaveBeenCalled();
});
test("an already cancelled inference call never reaches Core", async () => {
	const execute = vi.fn(),
		controller = new AbortController();
	controller.abort();
	await expect(
		createCoreInferenceFetch(config, { execute })(config.endpoint, {
			method: "POST",
			body,
			signal: controller.signal,
		}),
	).rejects.toThrow();
	expect(execute).not.toHaveBeenCalled();
});
test("the real OpenAI adapter parses brokered text and tool calls without direct network access", async () => {
	const data = [
		{
			choices: [
				{
					index: 0,
					delta: {
						role: "assistant",
						content: "TEST reply",
						tool_calls: [
							{
								index: 0,
								id: "TEST_tool",
								type: "function",
								function: { name: "read", arguments: '{"path":"TEST_README.md"}' },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
			usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
		},
	]
		.map((value) => `data: ${JSON.stringify({ id: "TEST", model: config.model, ...value })}\n\n`)
		.concat("data: [DONE]\n\n")
		.join("");
	const execute = vi.fn().mockResolvedValue({ status: 200, body: data });
	const direct = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("TEST_direct_network_forbidden"));
	const model: Model<"openai-completions"> = {
		id: config.model,
		name: "TEST model",
		provider: "pioneer-core",
		api: "openai-completions",
		baseUrl: "https://provider.example/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 128,
	};
	try {
		const stream = openAICompletionsApi().streamSimple(
			model,
			normalizeContext({ messages: [{ role: "user", content: "TEST hello", timestamp: 1 }] }),
			{
				apiKey: "TEST_placeholder",
				maxTokens: 8,
				maxRetries: 0,
				fetch: createCoreInferenceFetch(config, { execute }),
			},
		);
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toEqual(
			expect.arrayContaining([
				{ type: "text", text: "TEST reply" },
				{ type: "toolCall", id: "TEST_tool", name: "read", arguments: { path: "TEST_README.md" } },
			]),
		);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(direct).not.toHaveBeenCalled();
	} finally {
		direct.mockRestore();
	}
});
test("provider setup preserves API identity, uses Core and refuses raw keys or malformed file contents", async () => {
	const directory = mkdtempSync(join(tmpdir(), "TEST_core_provider_")),
		path = join(directory, "provider.json");
	const metadata = {
		...config,
		name: "TEST model",
		contextWindow: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const execute = vi
		.fn()
		.mockResolvedValue({
			status: 200,
			body: 'data: {"id":"TEST","choices":[{"index":0,"delta":{"content":"TEST"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
		});
	const direct = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("TEST_direct_network_forbidden"));
	try {
		writeFileSync(path, JSON.stringify(metadata));
		const provider = coreInferenceProvider(path, { execute });
		expect(provider.api).toBe("pioneer-core-chat");
		expect(provider.models?.[0]?.id).toBe("TEST_model");
		const model: Model<"pioneer-core-chat"> = {
			id: config.model,
			name: metadata.name,
			provider: "pioneer-core",
			api: "pioneer-core-chat",
			baseUrl: "https://provider.example/v1",
			reasoning: false,
			input: ["text"],
			cost: metadata.cost,
			contextWindow: 4096,
			maxTokens: 128,
		};
		const stream = provider.streamSimple!(
			model,
			normalizeContext({ messages: [{ role: "user", content: "TEST hello", timestamp: 1 }] }),
			{ maxTokens: 8 },
		);
		const message = await stream.result();
		expect(message.api).toBe("pioneer-core-chat");
		expect(message.stopReason).toBe("stop");
		expect(execute).toHaveBeenCalledTimes(1);
		expect(direct).not.toHaveBeenCalled();
		writeFileSync(path, JSON.stringify({ ...metadata, apiKey: "TEST_FORBIDDEN_RAW_KEY" }));
		expect(() => coreInferenceProvider(path)).toThrow("Invalid Core inference config");
		writeFileSync(path, "TEST_PRIVATE_MALFORMED_FILE");
		expect(() => coreInferenceProvider(path)).toThrow("Invalid Core inference config");
	} finally {
		direct.mockRestore();
		rmSync(directory, { recursive: true, force: true });
	}
});
