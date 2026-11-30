import { createServer, type IncomingMessage, type Server } from "node:http";

export interface FakeTask {
	id: string;
	title: string;
	body: string;
	status: string;
}

export interface Call {
	name: string;
	args: Record<string, any>;
	auth: string | undefined;
	session: string | undefined;
}

/** Tiny stand-in for the Office MCP endpoint; answers as SSE like the real one does. */
export class FakeOffice {
	server!: Server;
	port = 0;
	calls: Call[] = [];
	tasks: FakeTask[] = [];
	reportIntervalMs = 50;
	events: unknown[] = [];
	useJson = false;
	/** Cursor-addressed events (real Office behaviour): cursors never advance on their own. */
	cursorEvents = false;
	/** Scripted OpenAI-style model replies for POST /v1/chat/completions, consumed one per request. */
	modelScript: Array<{ tool?: { name: string; args: Record<string, unknown> }; text?: string }> = [];
	modelRequests = 0;
	private sessions = 0;

	get url() {
		return `http://127.0.0.1:${this.port}/mcp`;
	}

	async start() {
		this.server = createServer(async (req, res) => {
			const raw = await readBody(req);
			if (req.url?.startsWith("/v1/chat/completions")) return this.chat(res);
			const body = JSON.parse(raw);
			const reply = (result: unknown, id: unknown) => {
				const payload = JSON.stringify({ jsonrpc: "2.0", id, result });
				if (this.useJson) {
					res.setHeader("content-type", "application/json").end(payload);
				} else {
					res.setHeader("content-type", "text/event-stream").end(`event: message\ndata: ${payload}\n\n`);
				}
			};
			if (body.method === "initialize") {
				res.setHeader("Mcp-Session-Id", `sess-${++this.sessions}`);
				return reply({ protocolVersion: "2025-03-26", capabilities: {} }, body.id);
			}
			if (body.method === "notifications/initialized") return res.writeHead(202).end();
			if (body.method === "tools/call") {
				const { name, arguments: args } = body.params;
				this.calls.push({
					name,
					args,
					auth: req.headers.authorization,
					session: req.headers["mcp-session-id"] as string | undefined,
				});
				return reply({ content: [{ type: "text", text: JSON.stringify(this.handle(name, args)) }] }, body.id);
			}
			res.writeHead(400).end();
		});
		await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
		this.port = (this.server.address() as { port: number }).port;
	}

	private chat(res: import("node:http").ServerResponse) {
		const step = this.modelScript[this.modelRequests++] ?? { text: "done" };
		const chunk = (delta: object, finish: string | null, usage?: object) =>
			`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
		res.setHeader("content-type", "text/event-stream");
		const usage = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 };
		if (step.tool) {
			const call = { index: 0, id: `call_${this.modelRequests}`, type: "function", function: { name: step.tool.name, arguments: JSON.stringify(step.tool.args) } };
			res.write(chunk({ role: "assistant", tool_calls: [call] }, null));
			res.write(chunk({}, "tool_calls", usage));
		} else {
			res.write(chunk({ role: "assistant", content: step.text }, null));
			res.write(chunk({}, "stop", usage));
		}
		res.end("data: [DONE]\n\n");
	}

	private handle(name: string, args: Record<string, any>): unknown {
		switch (name) {
			case "workers_register":
				return { workerId: "w1", reportIntervalMs: this.reportIntervalMs };
			case "workers_report":
				return { ok: true };
			case "tasks_list":
				return { tasks: this.tasks };
			case "tasks_claim": {
				const task = this.tasks.find((t) => t.id === args.id);
				if (task) task.status = "in_progress";
				return { ok: true };
			}
			case "tasks_update": {
				const task = this.tasks.find((t) => t.id === args.id);
				if (task && args.status) task.status = args.status;
				return { ok: true };
			}
			case "events_wait": {
				// Real Office events are cursor-addressed and not consumed; model that for events carrying a cursor.
				const cursor = args.cursor ?? 0;
				const addressed = (this.events as Array<{ cursor?: number }>).filter((e) => typeof e.cursor === "number");
				if (this.cursorEvents) {
					const fresh = addressed.filter((e) => e.cursor! > cursor);
					this.events = this.events.filter((e) => typeof (e as { cursor?: number }).cursor === "number");
					return { events: fresh, nextCursor: Math.max(cursor, ...fresh.map((e) => e.cursor!)) };
				}
				return { events: this.events.splice(0), nextCursor: (args.cursor ?? 0) + 1 };
			}
			case "chat_send_message":
				return { id: `sent-${this.calls.length}` };
			default:
				return { ok: true };
		}
	}

	named(name: string) {
		return this.calls.filter((c) => c.name === name);
	}

	stop() {
		this.server.closeAllConnections();
		this.server.close();
	}
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let data = "";
		req.on("data", (d) => {
			data += d;
		});
		req.on("end", () => resolve(data));
	});
}
