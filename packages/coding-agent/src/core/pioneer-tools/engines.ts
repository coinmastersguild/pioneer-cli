/**
 * Pioneer engines for the tool directory (SPEC-059): Inference (`default` chat) and Analytics
 * (typed answers, no output tokens). Both bill the owner's Pioneer credits, not Claude's.
 */
import { AnalyticClient, type AnalyticQuestion, type AnalyticResult } from "../pioneer-analytic/client.ts";
import { cliRunner, type WorkerRunner } from "./workers.ts";

export const PIONEER_BASE_URL = (process.env.PIONEER_BASE_URL ?? "https://alpha.pioneers.dev").replace(/\/+$/, "");

export interface InferenceRequest {
	messages: { role: "system" | "user"; content: string }[];
	max_tokens?: number;
	/** Bulk jobs pass false: `default` then fails instead of falling back to paid Venice. */
	fallback?: boolean;
}

export interface InferenceResult {
	text: string;
	model: string;
	inputTokens?: number;
	outputTokens?: number;
}

export interface PioneerEngines {
	inference(request: InferenceRequest, signal?: AbortSignal): Promise<InferenceResult>;
	analytic(
		state: { role: string; content: string }[],
		questions: Record<string, AnalyticQuestion>,
		signal?: AbortSignal,
	): Promise<AnalyticResult>;
	analyticClient: AnalyticClient;
	/** True when `default` currently resolves to Beast (vLLM), so bulk work will not bill Venice. */
	defaultIsBeast(signal?: AbortSignal): Promise<boolean>;
	/** Headless coding-agent workers for pioneer_dispatch. */
	runner: WorkerRunner;
}

export function createEngines(apiKey: string, fetchImpl: typeof fetch = fetch): PioneerEngines {
	const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
	const analyticClient = new AnalyticClient({
		apiKey,
		endpoint: `${PIONEER_BASE_URL}/api/v1/analytic`,
		timeoutMs: 65_000,
		fetch: fetchImpl,
	});
	return {
		analyticClient,
		runner: cliRunner(apiKey),
		async inference({ messages, max_tokens, fallback = true }, signal) {
			const response = await fetchImpl(`${PIONEER_BASE_URL}/api/v1/chat/completions`, {
				method: "POST",
				headers: fallback ? headers : { ...headers, "x-pioneer-fallback": "none" },
				body: JSON.stringify({
					model: "default",
					messages,
					max_tokens,
					chat_template_kwargs: { enable_thinking: false },
				}),
				signal,
			});
			const body = (await response.json().catch(() => null)) as any;
			if (!response.ok) {
				throw new Error(
					`Pioneer inference failed (HTTP ${response.status}): ${body?.error?.message ?? body?.error ?? "unknown error"}`,
				);
			}
			return {
				text: body?.choices?.[0]?.message?.content ?? "",
				model: body?.model ?? "default",
				inputTokens: body?.usage?.prompt_tokens,
				outputTokens: body?.usage?.completion_tokens,
			};
		},
		analytic: (state, questions, signal) => analyticClient.evaluate(state, questions, signal),
		async defaultIsBeast(signal) {
			const response = await fetchImpl(`${PIONEER_BASE_URL}/api/v1/models`, { headers, signal });
			if (!response.ok) return false;
			const catalog = (await response.json().catch(() => null)) as any;
			const record = Array.isArray(catalog?.data) ? catalog.data.find((m: any) => m?.id === "default") : undefined;
			return record?.provider === "vllm";
		},
	};
}
