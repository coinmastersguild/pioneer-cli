import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export class PioneerCoreError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export interface CoreQuestion {
	type: "noul";
	instructions: string;
}

export interface CoreProtectedRequest {
	credential: string;
	purpose: string;
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
	url: string;
	body?: string;
}

/** Core credentials stay in files; this client never falls back to cloud analytics or discovery credentials. */
export class PioneerCoreClient {
	private readonly discoveryPath: string;
	private readonly tokenPath: string | undefined;
	private readonly request: typeof fetch;
	constructor(options: { discoveryPath?: string; tokenPath?: string; fetch?: typeof fetch } = {}) {
		this.discoveryPath = options.discoveryPath ?? join(homedir(), ".pioneer", "agent-api", "discovery.json");
		this.tokenPath = options.tokenPath ?? process.env.PIONEER_CORE_AGENT_TOKEN_FILE;
		this.request = options.fetch ?? fetch;
	}

	async call(path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 8000): Promise<unknown> {
		if (!this.tokenPath) throw new PioneerCoreError(401, "Core: awaiting approved connection");
		if (!path.startsWith("/v1/") || path.startsWith("//")) throw new Error("Invalid Core API path");
		const discovery: unknown = JSON.parse(await readFile(this.discoveryPath, "utf8"));
		if (!discovery || typeof discovery !== "object" || !("url" in discovery) || typeof discovery.url !== "string")
			throw new Error("Invalid Core discovery");
		const origin = new URL(discovery.url);
		if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.username || origin.password)
			throw new Error("Core must use local loopback HTTP");
		const token = (await readFile(this.tokenPath, "utf8")).trim();
		if (!token || /[\r\n]/.test(token)) throw new Error("Invalid Core token file");
		const response = await this.request(origin.origin + path, {
			method: body === undefined ? "GET" : "POST",
			redirect: "error",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) {
			const messages: Record<number, string> = {
				401: "Core: scoped token required",
				403: "Core: check access grants",
				423: "Core: unlock vault in app",
				429: "Core: analytics queue busy",
				503: "Core: evaluator unavailable",
			};
			throw new PioneerCoreError(
				response.status,
				messages[response.status] ?? `Core: request failed (${response.status})`,
			);
		}
		return response.json();
	}

	async execute(
		input: CoreProtectedRequest,
		signal?: AbortSignal,
	): Promise<{ requestId: string; status: number; body: string }> {
		let url: URL;
		try {
			url = new URL(input.url);
		} catch {
			throw new Error("Invalid protected request");
		}
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.hash ||
			input.url.length > 4000 ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(input.credential) ||
			!input.purpose.trim() ||
			input.purpose.length > 4000 ||
			!["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(input.method) ||
			Object.keys(input).some((key) => !["credential", "purpose", "method", "url", "body"].includes(key)) ||
			(input.body !== undefined && (typeof input.body !== "string" || Buffer.byteLength(input.body) > 256000))
		) {
			throw new Error("Invalid protected request");
		}
		let response: unknown;
		try {
			response = await this.call(
				"/v1/tools/execute",
				{
					...input,
					...(input.body !== undefined ? { headers: { "content-type": "application/json" } } : {}),
				},
				signal,
				45000,
			);
		} catch (error) {
			if (error instanceof PioneerCoreError && error.status === 403) {
				// Read safe readiness metadata; never retry the protected request.
				const status = await this.call("/v1/status", undefined, signal).catch(() => undefined);
				if (status && typeof status === "object" && "offline" in status && status.offline === true)
					throw new PioneerCoreError(
						403,
						"Core: approved API requests are disabled; enable them in native Settings",
					);
			}
			throw error;
		}
		if (!response || typeof response !== "object" || !("decision" in response))
			throw new Error("Invalid Core tool response");
		if (response.decision === "deny")
			throw new PioneerCoreError(403, "Core: protected request denied; inspect native policy and grants");
		if (
			response.decision !== "allow" ||
			!("requestId" in response) ||
			typeof response.requestId !== "string" ||
			!("result" in response) ||
			!response.result ||
			typeof response.result !== "object" ||
			!("status" in response.result) ||
			!Number.isInteger(response.result.status) ||
			typeof response.result.status !== "number" ||
			response.result.status < 100 ||
			response.result.status > 599 ||
			!("body" in response.result) ||
			typeof response.result.body !== "string" ||
			Buffer.byteLength(response.result.body) > 1000000
		) {
			throw new Error("Invalid Core tool response");
		}
		return { requestId: response.requestId, status: response.result.status, body: response.result.body };
	}

	async evaluate(
		text: string,
		questions: Record<string, CoreQuestion>,
		signal?: AbortSignal,
	): Promise<Record<string, number>> {
		const entries = Object.entries(questions);
		if (
			!text.length ||
			text.length > 2000 ||
			!entries.length ||
			entries.length > 4 ||
			entries.some(
				([key, q]) =>
					!/^[a-z][a-z0-9_]{0,30}$/.test(key) ||
					q.type !== "noul" ||
					!q.instructions.length ||
					q.instructions.length > 3000,
			)
		)
			throw new Error("Core analytics request exceeds typed API limits");
		const payload = await this.call("/v1/analytic/evaluate", { text, questions }, signal);
		if (
			!payload ||
			typeof payload !== "object" ||
			!("answers" in payload) ||
			!payload.answers ||
			typeof payload.answers !== "object"
		)
			throw new Error("Invalid Core analytics response");
		const answers: Record<string, number> = {};
		for (const [key] of entries) {
			const answer: unknown = (payload.answers as Record<string, unknown>)[key];
			if (typeof answer !== "number" || !Number.isFinite(answer) || answer < 0 || answer > 1)
				throw new Error("Invalid Core probability");
			answers[key] = answer;
		}
		return answers;
	}
}
