import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEngines, type PioneerEngines } from "../src/core/pioneer-tools/engines.ts";
import { handleMessage, serveStdio } from "../src/core/pioneer-tools/serve.ts";
import { callTool, projectFile } from "../src/core/pioneer-tools/tools.ts";

let root: string;
let outside: string;
const calls: any[] = [];
const engines = {
	async inference(request: any) {
		calls.push({ inference: request });
		return { text: "answer", model: "qwen-test", inputTokens: 50, outputTokens: 3 };
	},
	async analytic(state: any, questions: any) {
		calls.push({ analytic: { state, questions } });
		// Relevance follows whether the candidate mentions "billing".
		const answers: Record<string, any> = {};
		for (const id of Object.keys(questions)) {
			const index = Number(id.slice(1));
			const relevant = Number.isInteger(index) && String(state[index + 1]?.content ?? "").includes("billing");
			answers[id] = { type: "noul", noul: relevant ? 0.9 : 0.1 };
		}
		return { answers, usage: { input_tokens: 400 }, creditsCharged: 1 };
	},
	analyticClient: undefined as any,
	defaultIsBeast: async () => true,
	// Fake worker: writes the file named in its prompt.
	runner: async (cwd: string, prompt: string) => {
		const name = prompt.match(/create (\S+)/)?.[1];
		if (name) writeFileSync(join(cwd, name), "made by worker\n");
		return { code: 0, output: `created ${name}` };
	},
} as PioneerEngines;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "pioneer-tools-"));
	outside = mkdtempSync(join(tmpdir(), "pioneer-outside-"));
	writeFileSync(join(outside, "secret.txt"), "outside");
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "billing.ts"), "export function charge() {\n  // billing credits\n}\n");
	writeFileSync(join(root, "src", "media.ts"), "export function render() { return 'video'; }\n");
	writeFileSync(join(root, ".env"), "SECRET=1\n");
	symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "src"], { cwd: root });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: root });
});
afterAll(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
});

describe("pioneer tools", () => {
	it("never sends files outside the project or secret-looking files", () => {
		expect(() => projectFile(root, join(outside, "secret.txt"))).toThrow(/outside the project/);
		expect(() => projectFile(join(root, "src"), "../.env")).toThrow(/outside the project/);
		expect(() => projectFile(root, "link.txt")).toThrow(/outside the project/);
		expect(() => projectFile(root, ".env")).toThrow(/secret/);
		expect(projectFile(root, "src/billing.ts")).toMatch(/billing\.ts$/);
	});

	it("pioneer_read sends numbered lines and asks for citations", async () => {
		const result = await callTool(
			"pioneer_read",
			{ paths: ["src/billing.ts"], question: "What charges?" },
			engines,
			root,
		);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe(
			"answer\n\n— Pioneer qwen-test · 50 in / 3 out tokens · read 1 file(s) for you",
		);
		const { messages } = calls.at(-1).inference;
		expect(messages[0].content).toMatch(/path:line/);
		expect(messages[1].content).toContain(
			'<file path="src/billing.ts">\n1: export function charge() {\n2:   // billing credits',
		);
	});

	it("a refused path is a tool error, not a crash", async () => {
		const result = await callTool("pioneer_inference", { prompt: "x", paths: [".env"] }, engines, root);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/secret/);
	});

	it("pioneer_find ranks project files with Analytics and skips secrets", async () => {
		const result = await callTool("pioneer_find", { query: "billing credits", k: 2 }, engines, root);
		const text = result.content[0].text;
		expect(text.split("\n")[0]).toBe("0.90  src/billing.ts");
		expect(text).not.toContain(".env");
		expect(text).not.toContain("link.txt");
		expect(text).toMatch(/searched 2 files, scored 2 · 1 credit/);
	});

	it("pioneer_find falls back to keyword order when Analytics is down", async () => {
		const down = {
			...engines,
			analytic: async () => {
				throw new Error("Pioneer Analytic request failed (503)");
			},
		};
		const result = await callTool("pioneer_find", { query: "billing credits" }, down, root);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toMatch(/^ {2}src\/billing\.ts/);
		expect(result.content[0].text).toMatch(/keyword ranking only \(Pioneer Analytics unavailable: .*503/);
	});

	it("pioneer_analytic judges file contents", async () => {
		const questions = { c0: { type: "noul", instructions: "About billing?" } };
		const result = await callTool("pioneer_analytic", { paths: ["src/billing.ts"], questions }, engines, root);
		expect(result.isError).toBeUndefined();
		expect(calls.at(-1).analytic.state[0].content).toContain("billing credits");
	});
});

describe("pioneer_dispatch", () => {
	it("runs tasks in separate worktrees, gates on the check, and leaves the checkout alone", async () => {
		const started = await callTool(
			"pioneer_dispatch",
			{
				tasks: [
					{ prompt: "create a.txt", paths: ["a.txt"] },
					{ prompt: "create b.md", paths: ["b.md"] },
				],
				check: 'case "$PIONEER_TASK_PATHS" in *.md) exit 1;; esac',
				parallel: 2,
			},
			engines,
			root,
		);
		const id = started.content[0].text.match(/job (\w+)/)![1];
		const status = (await callTool("pioneer_job", { job: id, wait_seconds: 30 }, engines, root)).content[0].text;
		expect(status).toMatch(/finished .* 1 done, 1 failed/);
		expect(status).toMatch(/#0 done · check pass .*1 file changed/);
		expect(status).toMatch(/#1 failed · check fail/);
		const patch = status.match(/(\S+w0\.patch)/)![1];
		expect(readFileSync(patch, "utf8")).toContain("+made by worker");
		expect(existsSync(join(root, "a.txt"))).toBe(false);
		expect(execFileSync("git", ["worktree", "list"], { cwd: root }).toString().trim().split("\n")).toHaveLength(1);
	});

	it("works in another repo given by `repo`", async () => {
		const other = mkdtempSync(join(tmpdir(), "pioneer-repo-"));
		writeFileSync(join(other, "x.txt"), "x\n");
		execFileSync("git", ["init", "-q"], { cwd: other });
		execFileSync("git", ["add", "."], { cwd: other });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: other });
		const started = await callTool(
			"pioneer_dispatch",
			{ tasks: [{ prompt: "create c.txt" }], repo: other },
			engines,
			root,
		);
		const id = started.content[0].text.match(/job (\w+)/)![1];
		const status = (await callTool("pioneer_job", { job: id, wait_seconds: 30 }, engines, root)).content[0].text;
		expect(status).toContain(`Apply in ${realpathSync(other)}`);
		rmSync(other, { recursive: true, force: true });
	});

	it("validates input", async () => {
		expect((await callTool("pioneer_dispatch", { tasks: [] }, engines, root)).isError).toBe(true);
		expect((await callTool("pioneer_job", { job: "nope" }, engines, root)).isError).toBe(true);
	});
});

describe("engines", () => {
	it("bulk inference refuses the Venice fallback; defaultIsBeast reads the catalog", async () => {
		const seen: { url: string; headers: Headers }[] = [];
		let provider = "vllm";
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			seen.push({ url, headers: new Headers(init?.headers) });
			if (url.endsWith("/models")) return Response.json({ data: [{ id: "default", provider }] });
			return Response.json({ model: "qwen-test", choices: [{ message: { content: "hi" } }], usage: {} });
		}) as typeof fetch;
		const live = createEngines("sk-pioneer-test", fakeFetch);
		expect(await live.defaultIsBeast()).toBe(true);
		provider = "venice";
		expect(await live.defaultIsBeast()).toBe(false);
		await live.inference({ messages: [{ role: "user", content: "x" }], fallback: false });
		expect(seen.at(-1)!.headers.get("x-pioneer-fallback")).toBe("none");
		await live.inference({ messages: [{ role: "user", content: "x" }] });
		expect(seen.at(-1)!.headers.has("x-pioneer-fallback")).toBe(false);
	});
});

describe("stdio MCP server", () => {
	it("initialize → tools/list → tools/call over newline-delimited JSON", async () => {
		const input = new PassThrough();
		const lines: string[] = [];
		const done = serveStdio({ engines, root, version: "test", input, write: (line) => lines.push(line) });
		const send = (msg: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
		send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
		send({ method: "notifications/initialized" });
		send({ id: 2, method: "tools/list" });
		send({
			id: 3,
			method: "tools/call",
			params: { name: "pioneer_read", arguments: { paths: ["src/media.ts"], question: "?" } },
		});
		input.write("not json\n");
		input.end();
		await done;
		const replies = lines.map((line) => JSON.parse(line));
		const byId = (id: number | null) => replies.find((r) => r.id === id);
		expect(byId(1).result.serverInfo.name).toBe("pioneer");
		expect(byId(2).result.tools.map((t: any) => t.name)).toEqual([
			"pioneer_inference",
			"pioneer_read",
			"pioneer_find",
			"pioneer_analytic",
			"pioneer_dispatch",
			"pioneer_job",
		]);
		expect(byId(3).result.content[0].text).toMatch(/^answer/);
		expect(byId(null).error.code).toBe(-32700);
		expect(replies).toHaveLength(4); // the notification gets no reply
	});

	it("rejects unknown tools", async () => {
		const reply: any = await handleMessage(
			{ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "qwen_ask" } },
			{ engines, root, version: "test" },
		);
		expect(reply.error.code).toBe(-32602);
	});
});
