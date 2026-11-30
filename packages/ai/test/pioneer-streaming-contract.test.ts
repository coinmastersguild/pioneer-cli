import { afterEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import { createModels } from "../src/models.ts";
import { PIONEER_GLM53_MODEL_ID, PIONEER_MODEL, pioneerProvider } from "../src/providers/pioneer.ts";
import { retryAssistantCall } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => vi.unstubAllGlobals());

describe("Pioneer model discovery", () => {
	it("adds the explicit GLM route with its live window and removes it when unavailable", async () => {
		const models = createModels({
			authContext: {
				env: async (name) => (name === "PIONEER_API_KEY" ? "synthetic-key" : undefined),
				fileExists: async () => false,
			},
		});
		models.setProvider(pioneerProvider());
		const fetchCatalog = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchCatalog);
		fetchCatalog.mockImplementation(async (_url, init) => {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-key");
			return Response.json({
				data: [{ id: PIONEER_GLM53_MODEL_ID, context_window: 1048576, max_output_tokens: 16384 }],
			});
		});
		expect(models.getModel("pioneer", PIONEER_GLM53_MODEL_ID)).toBeUndefined();
		expect((await models.refresh()).errors.size).toBe(0);
		expect(fetchCatalog).toHaveBeenCalledWith(`${PIONEER_MODEL.baseUrl}/models`, expect.anything());
		expect(models.getModel("pioneer", PIONEER_GLM53_MODEL_ID)).toMatchObject({
			contextWindow: 1048576,
			maxTokens: 16384,
		});
		expect(models.getModel("pioneer", "auto")).toEqual(PIONEER_MODEL);

		fetchCatalog.mockImplementation(async () => Response.json({ data: [] }));
		expect((await models.refresh()).errors.size).toBe(0);
		expect(models.getModel("pioneer", PIONEER_GLM53_MODEL_ID)).toBeUndefined();
	});
});

// Exercise the real OpenAI SDK with synthetic HTTP responses; never call Pioneer.
function event(delta: Record<string, string>, finishReason: string | null = null): string {
	return `data: ${JSON.stringify({
		id: "synthetic-request",
		model: "synthetic-upstream",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

function response(body: string, status = 200): Response {
	const bytes = new TextEncoder().encode(body);
	let offset = 0;
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (offset >= bytes.length) {
					controller.close();
					return;
				}
				// Split JSON, SSE boundaries, and UTF-8 sequences across network reads.
				controller.enqueue(bytes.slice(offset, offset + 7));
				offset += 7;
			},
		}),
		{
			status,
			headers: {
				"content-type": status === 200 ? "text/event-stream" : "application/json",
				"x-request-id": "synthetic-request",
			},
		},
	);
}

describe("Pioneer streaming HTTP contract", () => {
	it("preserves a large request and parses fragmented UTF-8 output with heartbeats", async () => {
		const text = "reference data ".repeat(80_000);
		let sentBody: unknown;
		let receivedHeaders: unknown;
		const result = await stream(
			PIONEER_MODEL,
			normalizeContext({ messages: [{ role: "user", content: text, timestamp: 0 }] }),
			{
				apiKey: "synthetic-key",
				maxRetries: 0,
				fetch: async (_url, options) => {
					expect(typeof options?.body).toBe("string");
					sentBody = JSON.parse(options?.body as string);
					return response(`: heartbeat\n\n${event({ content: "café 漢字" })}${event({}, "stop")}data: [DONE]\n\n`);
				},
				onResponse: (value) => {
					receivedHeaders = value;
				},
			},
		).result();
		expect(sentBody).toMatchObject({ model: "auto", stream: true, messages: [{ role: "user", content: text }] });
		expect(receivedHeaders).toMatchObject({ status: 200, headers: { "x-request-id": "synthetic-request" } });
		expect(result.stopReason).toBe("stop");
		expect(result.responseModel).toBe("synthetic-upstream");
		expect(result.content).toEqual([{ type: "text", text: "café 漢字" }]);
	});

	it.each([
		{
			name: "DONE without finish_reason",
			body: `${event({ content: "partial" })}data: [DONE]\n\n`,
			error: "Stream ended without finish_reason",
		},
		{
			name: "EOF without finish_reason",
			body: event({ content: "partial" }),
			error: "Stream ended without finish_reason",
		},
		{ name: "heartbeat then EOF", body: ": heartbeat\n\n", error: "Stream ended without finish_reason" },
		{
			name: "explicit network_error",
			body: event({}, "network_error"),
			error: "Provider finish_reason: network_error",
		},
		{
			name: "in-stream context error",
			body: 'data: {"error":{"message":"synthetic context limit exceeded","code":"context_length_exceeded"}}\n\n',
			error: "synthetic context limit exceeded",
		},
		{
			name: "HTTP 413",
			status: 413,
			body: '{"error":{"message":"synthetic payload too large"}}',
			error: "synthetic payload too large",
		},
	])("reports $name as failure", async ({ body, status, error }) => {
		const result = await stream(
			PIONEER_MODEL,
			normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
			{ apiKey: "synthetic-key", maxRetries: 0, fetch: async () => response(body, status) },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(error);
	});

	it("retries a truncated stream and returns the complete replacement response", async () => {
		let requests = 0;
		const result = await retryAssistantCall(
			() =>
				stream(PIONEER_MODEL, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), {
					apiKey: "synthetic-key",
					maxRetries: 0,
					fetch: async () => {
						requests++;
						return response(
							requests === 1
								? event({ content: "partial" })
								: `${event({ content: "complete" })}${event({}, "stop")}data: [DONE]\n\n`,
						);
					},
				}).result(),
			{ enabled: true, maxRetries: 1, baseDelayMs: 1 },
			undefined,
		);
		expect(requests).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "complete" }]);
	});
});
