/**
 * `pioneer mcp serve`: the local Pioneer tool directory as a stdio MCP server (SPEC-059 M1).
 *   claude mcp add -s user pioneer -- pioneer mcp serve
 * Newline-delimited JSON-RPC on stdin/stdout; logs go to stderr only.
 */
import { createInterface } from "node:readline";
import type { PioneerEngines } from "./engines.ts";
import { callTool, TOOL_DEFINITIONS } from "./tools.ts";

const INSTRUCTIONS = `Pioneer tools read this project's files on the local machine and send them to Pioneer's own models, so the file contents never enter your context and cost Pioneer credits instead of your tokens.
Before opening files to orient yourself, use pioneer_find to locate the relevant ones, then pioneer_read to ask questions about them; open a file yourself only when you need exact text to edit.
Use pioneer_analytic for cheap yes/no, pick-one and scoring decisions; pioneer_inference for summaries, drafts and first-pass reviews.
Pioneer's models are weaker than you: verify what matters before acting on it.`;

export interface ServeOptions {
	engines: PioneerEngines;
	root: string;
	version: string;
	input?: NodeJS.ReadableStream;
	write?: (line: string) => void;
}

export async function handleMessage(msg: any, options: ServeOptions): Promise<object | undefined> {
	const reply = (body: object) => ({ jsonrpc: "2.0", id: msg?.id ?? null, ...body });
	if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
		return reply({ error: { code: -32600, message: "Invalid request" } });
	}
	if (msg.id === undefined) return undefined; // notification
	switch (msg.method) {
		case "initialize":
			return reply({
				result: {
					protocolVersion:
						typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "pioneer", title: "Pioneer", version: options.version },
					instructions: INSTRUCTIONS,
				},
			});
		case "ping":
			return reply({ result: {} });
		case "tools/list":
			return reply({ result: { tools: TOOL_DEFINITIONS } });
		case "tools/call": {
			const name = msg.params?.name;
			if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
				return reply({ error: { code: -32602, message: `Unknown tool: ${name}` } });
			}
			return reply({ result: await callTool(name, msg.params.arguments ?? {}, options.engines, options.root) });
		}
		default:
			return reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } });
	}
}

/** Serve until stdin closes. Requests run concurrently so a slow inference never blocks a ping. */
export async function serveStdio(options: ServeOptions): Promise<void> {
	const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
	const pending = new Set<Promise<void>>();
	for await (const line of createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })) {
		if (!line.trim()) continue;
		let msg: any;
		try {
			msg = JSON.parse(line);
		} catch {
			write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
			continue;
		}
		const task = handleMessage(msg, options)
			.then((response) => {
				if (response) write(JSON.stringify(response));
			})
			.catch((error) => console.error(`[pioneer mcp] ${error instanceof Error ? error.message : error}`))
			.finally(() => pending.delete(task));
		pending.add(task);
	}
	await Promise.all(pending);
}
