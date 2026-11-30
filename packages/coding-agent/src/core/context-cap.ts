/**
 * Live working-context cap helpers: `/context` argument parsing, API window detection,
 * and automatic lowering after a provider-reported context overflow.
 */

export type ContextCapArg =
	| { kind: "show" }
	| { kind: "set"; tokens: number }
	| { kind: "max" }
	| { kind: "reset" }
	| { kind: "error"; message: string };

const MIN_CAP = 4096;

/** `/context` argument: nothing | 128k | 131072 | max | reset. */
export function parseContextCapArg(arg: string): ContextCapArg {
	const text = arg.trim().toLowerCase();
	if (!text) return { kind: "show" };
	if (text === "max") return { kind: "max" };
	if (text === "reset" || text === "default") return { kind: "reset" };
	const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(text);
	if (!match) return { kind: "error", message: `Expected a token count (e.g. 128k, 131072), "max" or "reset"; got "${arg.trim()}".` };
	const scale = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1024 : 1;
	const tokens = Math.round(Number(match[1]) * scale);
	if (tokens < MIN_CAP) return { kind: "error", message: `Minimum context cap is ${MIN_CAP} tokens.` };
	return { kind: "set", tokens };
}

/** Pull the model's real limit out of a provider overflow message, when it states one. */
export function parseOverflowLimit(message: string | undefined): number | undefined {
	if (!message) return undefined;
	const patterns = [
		/maximum context length (?:is|of) ([\d,]+)/i,
		/maximum context length \(([\d,]+)\)/i,
		/exceeds the limit of ([\d,]+)/i,
		/maximum allowed input length of ([\d,]+)/i,
		/maximum number of tokens allowed \(([\d,]+)\)/i,
	];
	for (const pattern of patterns) {
		const hit = pattern.exec(message)?.[1];
		if (hit) return Number(hit.replace(/,/g, ""));
	}
	return undefined;
}

/**
 * Next cap after an overflow. Uses 90% of the provider's stated limit, else 75% of the
 * smaller of the current cap and the context that failed. Undefined when it cannot go lower.
 */
export function lowerCapAfterOverflow(current: number, failedTokens: number, statedLimit?: number): number | undefined {
	const candidate = statedLimit
		? Math.floor(statedLimit * 0.9)
		: Math.floor((failedTokens > 0 ? Math.min(current, failedTokens) : current) * 0.75);
	const next = Math.max(MIN_CAP, candidate);
	return next < current ? next : undefined;
}

/** Context window the Pioneer API advertises for a model id (`auto` is resolved server-side). */
export async function fetchApiContextWindow(
	baseUrl: string,
	modelId: string,
	headers: Record<string, string>,
	signal?: AbortSignal,
): Promise<number | undefined> {
	const url = new URL("/api/v1/models", baseUrl);
	const response = await fetch(url, { headers: { accept: "application/json", ...headers }, signal });
	if (!response.ok) return undefined;
	const body = (await response.json()) as { data?: Array<{ id?: string; context_window?: unknown }> };
	const window = body.data?.find((m) => m.id === modelId)?.context_window;
	return typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : undefined;
}
