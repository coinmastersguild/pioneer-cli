export type WorkerState = "idle" | "busy" | "stopping";

export interface Sample {
	ts: number;
	promptTokens: number;
	completionTokens: number;
	ttftMs?: number;
}

export interface RegisterInfo {
	dir: string;
	hostname: string;
	pid: number;
	model: string;
	version: string;
}

export interface OfficeTask {
	id: string;
	title: string;
	body?: string | null;
	status: string;
	[key: string]: unknown;
}

/** One `events_poll`/`events_wait` item. A DM or @mention of this agent arrives as kind "mention"; DMs have a `dm:` channelId. */
export interface OfficeEvent {
	cursor?: number;
	kind?: string;
	agentId?: string;
	channelId?: string;
	messageId?: string;
	body?: string;
	mentioner?: { wallet?: string; handle?: string; name?: string };
	mentionedHandle?: string;
	createdAt?: number;
	[key: string]: unknown;
}

interface JsonRpcResponse {
	result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: unknown };
	error?: { code: number; message: string };
}

/** An SSE body carries one or more `data:` lines; the response to our request is the one with a result or error. */
function parseBody(text: string, contentType: string): JsonRpcResponse {
	if (!contentType.includes("text/event-stream")) return JSON.parse(text) as JsonRpcResponse;
	let last: JsonRpcResponse | undefined;
	for (const line of text.split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		const parsed = JSON.parse(line.slice(5).trim()) as JsonRpcResponse;
		if (parsed.result || parsed.error) last = parsed;
	}
	if (!last) throw new Error("Office returned an event stream without a response");
	return last;
}

/** Minimal MCP-over-HTTP client: just enough JSON-RPC for the Office worker contract. */
export class OfficeClient {
	private sessionId: string | undefined;
	private nextId = 1;
	private workerId: string | undefined;
	private pending: Sample[] = [];
	private lastReport = 0;
	reportIntervalMs = 5000;
	/** Free-text "what am I doing" sent with each report; dropped for good if this Office rejects the extra field. */
	activity: string | undefined;
	private activitySupported = true;
	private recent: Sample[] = [];
	/** Completion tokens over the worker's lifetime, kept locally so chat can answer without asking Office. */
	tokensGenerated = 0;

	private readonly url: string;
	private readonly key: string;
	private readonly now: () => number;

	constructor(url: string, key: string, now: () => number = Date.now) {
		this.url = url;
		this.key = key;
		this.now = now;
	}

	private async post(body: object, signal?: AbortSignal): Promise<Response> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${this.key}`,
		};
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
		return await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body), signal });
	}

	async connect(): Promise<void> {
		const res = await this.post({
			jsonrpc: "2.0",
			id: this.nextId++,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "pioneer-worker", version: "1" },
			},
		});
		if (!res.ok) throw new Error(`Office initialize failed: HTTP ${res.status}`);
		this.sessionId = res.headers.get("Mcp-Session-Id") ?? undefined;
		parseBody(await res.text(), res.headers.get("content-type") ?? "");
		await (await this.post({ jsonrpc: "2.0", method: "notifications/initialized" })).text();
	}

	async call<T = unknown>(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
		if (!this.sessionId && this.nextId === 1) await this.connect();
		const res = await this.post(
			{ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } },
			signal,
		);
		if (!res.ok) throw new Error(`Office ${name} failed: HTTP ${res.status}`);
		const rpc = parseBody(await res.text(), res.headers.get("content-type") ?? "");
		if (rpc.error) throw new Error(`Office ${name}: ${rpc.error.message}`);
		const text = rpc.result?.content?.find((c) => c.type === "text")?.text;
		if (rpc.result?.isError) throw new Error(`Office ${name} rejected: ${text ?? "unknown error"}`);
		if (rpc.result?.structuredContent) return rpc.result.structuredContent as T;
		return (text ? JSON.parse(text) : {}) as T;
	}

	async register(info: RegisterInfo): Promise<{ workerId: string; reportIntervalMs: number }> {
		const res = await this.call<{ workerId: string; reportIntervalMs: number }>("workers_register", { ...info });
		this.workerId = res.workerId;
		this.reportIntervalMs = res.reportIntervalMs;
		return res;
	}

	addSample(sample: Sample): void {
		this.pending.push(sample);
		this.recent.push(sample);
		this.tokensGenerated += sample.completionTokens;
	}

	/** Own tok/s over the last minute, from local samples (never from Office, which may be down). */
	tokPerSec1m(): number {
		const cutoff = this.now() - 60_000;
		this.recent = this.recent.filter((s) => s.ts >= cutoff);
		return Math.round((this.recent.reduce((n, s) => n + s.completionTokens, 0) / 60) * 10) / 10;
	}

	/**
	 * Sends the batched samples, but at most once per reportIntervalMs unless forced. Returns whether a
	 * call was made. Samples are kept when the call fails so a flaky Office does not lose throughput data.
	 */
	async report(state: WorkerState, taskId?: string, force = false): Promise<boolean> {
		if (!this.workerId) throw new Error("report before register");
		if (!force && this.now() - this.lastReport < this.reportIntervalMs) return false;
		const samples = this.pending;
		this.pending = [];
		this.lastReport = this.now();
		try {
			try {
				await this.call("workers_report", {
					workerId: this.workerId,
					state,
					taskId,
					samples,
					...(this.activitySupported && this.activity ? { activity: this.activity } : {}),
				});
			} catch (error) {
				// A strict schema would reject `activity` and silence the heartbeat; retry bare and stop sending it.
				if (!this.activitySupported || !this.activity) throw error;
				this.activitySupported = false;
				await this.call("workers_report", { workerId: this.workerId, state, taskId, samples });
			}
		} catch (error) {
			this.pending = [...samples, ...this.pending];
			throw error;
		}
		return true;
	}

	tasksList() {
		return this.call<{ tasks: OfficeTask[] }>("tasks_list");
	}
	tasksClaim(id: string) {
		return this.call("tasks_claim", { id });
	}
	tasksComment(taskId: string, body: string) {
		return this.call("tasks_comment", { taskId, body });
	}
	tasksUpdate(id: string, fields: { status?: string; body?: string; title?: string }) {
		return this.call("tasks_update", { id, ...fields });
	}
	eventsWait(cursor: number, timeoutMs = 8000, signal?: AbortSignal) {
		return this.call<{ events: OfficeEvent[]; nextCursor: number }>("events_wait", { cursor, timeoutMs }, signal);
	}
	chatSend(channelId: string, body: string) {
		return this.call("chat_send_message", { channelId, body });
	}
}
