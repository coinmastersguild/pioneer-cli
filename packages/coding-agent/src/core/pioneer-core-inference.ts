import { readFileSync } from "node:fs";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ProviderConfig } from "./extensions/types.ts";
import { type CoreProtectedRequest, PioneerCoreClient } from "./pioneer-core.ts";

interface CoreInferenceRoute {
	credential: string;
	endpoint: string;
	purpose: string;
	model: string;
	maxTokens: number;
}
interface CoreExecutor {
	execute(input: CoreProtectedRequest, signal?: AbortSignal): Promise<{ status: number; body: string }>;
}
const refused = () =>
	Response.json(
		{ error: { message: "Core inference refused. Check the native grant, API enablement and sealed policy." } },
		{ status: 400 },
	);

/** One broker execution per model request; SDK retries cannot repeat a protected call. */
export function createCoreInferenceFetch(config: CoreInferenceRoute, client: CoreExecutor): typeof fetch {
	let attempted = false;
	return async (input, init) => {
		const request = new Request(input, init);
		request.signal.throwIfAborted();
		if (attempted) return refused();
		attempted = true;
		try {
			if (request.url !== config.endpoint || request.method !== "POST") return refused();
			const body = await request.text();
			if (Buffer.byteLength(body) > 256000) return refused();
			const payload: unknown = JSON.parse(body);
			if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== config.model)
				return refused();
			const budget =
				"max_tokens" in payload
					? payload.max_tokens
					: "max_completion_tokens" in payload
						? payload.max_completion_tokens
						: undefined;
			if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget < 1 || budget > config.maxTokens)
				return refused();
			const result = await client.execute(
				{ credential: config.credential, purpose: config.purpose, method: "POST", url: config.endpoint, body },
				request.signal,
			);
			// Native Core returns the complete bounded response after secret and lease checks.
			// Preserve SSE bytes for the existing OpenAI parser; all SDK headers are discarded.
			if (result.status < 200 || result.status >= 300) return refused();
			return new Response(result.body, { status: result.status, headers: { "content-type": "text/event-stream" } });
		} catch {
			request.signal.throwIfAborted();
			return refused();
		}
	};
}

/** Explicit operator configuration, never an implicit provider or direct-key fallback. */
export function coreInferenceProvider(path: string, client: CoreExecutor = new PioneerCoreClient()): ProviderConfig {
	let value: unknown;
	try {
		const content = readFileSync(path, "utf8");
		if (Buffer.byteLength(content) > 16000) throw Error();
		value = JSON.parse(content);
	} catch {
		throw Error("Invalid Core inference config");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid Core inference config");
	const config = value as Record<string, unknown>;
	if (
		Object.keys(config).some(
			(key) =>
				!["credential", "endpoint", "purpose", "model", "name", "maxTokens", "contextWindow", "cost"].includes(key),
		) ||
		typeof config.credential !== "string" ||
		!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(config.credential) ||
		typeof config.endpoint !== "string" ||
		typeof config.purpose !== "string" ||
		!config.purpose.trim() ||
		config.purpose.length > 4000 ||
		typeof config.model !== "string" ||
		!config.model.trim() ||
		config.model.length > 200 ||
		typeof config.name !== "string" ||
		!config.name.trim() ||
		config.name.length > 200 ||
		typeof config.maxTokens !== "number" ||
		!Number.isSafeInteger(config.maxTokens) ||
		config.maxTokens < 1 ||
		typeof config.contextWindow !== "number" ||
		!Number.isSafeInteger(config.contextWindow) ||
		config.contextWindow < config.maxTokens ||
		!config.cost ||
		typeof config.cost !== "object"
	)
		throw Error("Invalid Core inference config");
	const endpoint = new URL(config.endpoint),
		cost = config.cost as Record<string, unknown>;
	if (
		endpoint.protocol !== "https:" ||
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		!endpoint.pathname.endsWith("/chat/completions") ||
		["input", "output", "cacheRead", "cacheWrite"].some(
			(key) => typeof cost[key] !== "number" || !Number.isFinite(cost[key]) || Number(cost[key]) < 0,
		)
	)
		throw Error("Invalid Core inference config");
	const route: CoreInferenceRoute = {
		credential: config.credential,
		endpoint: endpoint.href,
		purpose: config.purpose,
		model: config.model,
		maxTokens: config.maxTokens,
	};
	const apiKey = "core-broker-handle-only";
	return {
		name: "Pioneer Core broker",
		baseUrl: endpoint.href.slice(0, -"/chat/completions".length),
		apiKey,
		api: "pioneer-core-chat",
		models: [
			{
				id: route.model,
				name: config.name,
				reasoning: false,
				input: ["text"],
				contextWindow: config.contextWindow,
				maxTokens: route.maxTokens,
				cost: {
					input: Number(cost.input),
					output: Number(cost.output),
					cacheRead: Number(cost.cacheRead),
					cacheWrite: Number(cost.cacheWrite),
				},
			},
		],
		streamSimple(model, context, options) {
			return openAICompletionsApi().streamSimple(model, context, {
				...options,
				apiKey,
				maxRetries: 0,
				fetch: createCoreInferenceFetch(route, client),
			});
		},
	};
}
