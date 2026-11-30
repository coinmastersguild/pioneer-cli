import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ChatModel, isAddressed, isSelfQuestion } from "../../src/core/worker/chat.ts";
import { runWorkerLoop } from "../../src/core/worker/loop.ts";
import { OfficeClient } from "../../src/core/worker/office-client.ts";
import { FakeOffice } from "./fake-office.ts";

let office: FakeOffice;
let root: string;
let dir: string;
let n = 0;
const controllers: AbortController[] = [];

beforeEach(async () => {
	office = new FakeOffice();
	await office.start();
	office.cursorEvents = true;
	root = realpathSync(mkdtempSync(join(tmpdir(), "worker-chat-")));
	dir = join(root, "work");
	mkdirSync(dir);
	n = 0;
});
afterEach(() => {
	for (const c of controllers.splice(0)) c.abort();
	office.stop();
	rmSync(root, { recursive: true, force: true });
});

const human = { wallet: "0xaA90", handle: "", name: "Highlander" };
const peer = { wallet: "agent:peer-id", handle: "", name: "Peer" };
/** Same field names as the real Office `mention` event (DMs use a `dm:` channelId). */
function mention(body: string, o: { id?: string; channel?: string; from?: typeof human } = {}) {
	n++;
	return {
		cursor: n,
		agentId: "me-id",
		kind: "mention",
		channelId: o.channel ?? "dm:agent:me:0xaa90",
		messageId: o.id ?? `m${n}`,
		body,
		mentioner: o.from ?? human,
		mentionedHandle: "me",
		createdAt: Date.now(),
	};
}

function start(chat: { model?: ChatModel; statePath?: string; minGapMs?: number }, createSession?: () => Promise<never>) {
	const controller = new AbortController();
	controllers.push(controller);
	const run = runWorkerLoop({
		dir,
		client: new OfficeClient(office.url, "k"),
		model: "pioneer/test-model",
		version: "t",
		signal: controller.signal,
		createSession: createSession ?? (async () => Promise.reject(new Error("no task expected"))),
		chat: { model: chat.model ?? (async () => "model says hi"), statePath: chat.statePath, minGapMs: chat.minGapMs ?? 0, modelTimeoutMs: 300 },
	});
	return { controller, run };
}
const sent = () => office.named("chat_send_message");
async function until(cond: () => boolean, ms = 5000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timeout waiting for condition");
		await new Promise((r) => setTimeout(r, 25));
	}
}
async function stop(r: { controller: AbortController; run: Promise<number> }) {
	r.controller.abort();
	await r.run;
}

describe("chat intake rules", () => {
	it("classifies addressed events", () => {
		expect(isAddressed(mention("hi"))).toBe(true);
		expect(isAddressed({ ...mention("hi"), kind: "task_assigned" })).toBe(false);
		expect(isAddressed(mention("hi", { from: { ...peer, wallet: "agent:me-id" } }))).toBe(false);
		expect(isAddressed(mention("hi", { from: peer }))).toBe(false);
		expect(isAddressed(mention("@me hi", { from: peer }))).toBe(true);
	});
	it("treats directory/status questions (typos included) as self questions", () => {
		expect(isSelfQuestion("what directrory are you in?")).toBe(true);
		expect(isSelfQuestion("write me a poem")).toBe(false);
	});
});

describe("worker chat replies", () => {
	it("answers a DM with the real directory while idle, from facts and not the model", async () => {
		office.events.push(mention("what directrory are you in?"));
		const r = start({ model: async () => "I am in /wrong/place" });
		await until(() => sent().length === 1);
		expect(sent()[0].args.channelId).toBe("dm:agent:me:0xaa90");
		expect(sent()[0].args.body).toContain(`I'm ${dir} (idle, model pioneer/test-model, 0 task(s) done`);
		expect(sent()[0].args.body).not.toContain("wrong");
		await stop(r);
	});

	it("uses the model for other questions", async () => {
		office.events.push(mention("summarize your job"));
		const r = start({});
		await until(() => sent().length === 1);
		expect(sent()[0].args.body).toBe("model says hi");
		await stop(r);
	});

	it("answers while a task is running, without touching the task session", async () => {
		office.tasks.push({ id: "t1", title: "slow job", body: `dir: ${dir}`, status: "open" });
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const r = start({}, (async () => {
			await gate;
			throw new Error("task ends");
		}) as never);
		await until(() => office.named("tasks_claim").length === 1);
		office.events.push(mention("what directory are you in?"));
		await until(() => sent().length === 1);
		expect(sent()[0].args.body).toContain(`I'm ${dir} (busy, task t1: slow job`);
		expect(office.named("workers_report").some((c) => c.args.activity === "task t1: slow job")).toBe(true);
		release();
		await stop(r);
	});

	it("falls back to the template when the model fails or times out", async () => {
		office.events.push(mention("tell me a story"), mention("tell me another story"));
		let calls = 0;
		const r = start({
			model: async ({ signal }) => {
				if (++calls === 1) throw new Error("model down");
				await new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("slow"))));
				return "";
			},
		});
		await until(() => sent().length === 2);
		for (const c of sent()) expect(c.args.body).toContain(`I'm ${dir} (idle`);
		await stop(r);
	});

	it("ignores own messages and agent messages unless @mentioned", async () => {
		office.events.push(
			mention("hello", { from: { ...peer, wallet: "agent:me-id" } }),
			mention("hello bot", { from: peer }),
			mention("@me what directory?", { from: peer }),
		);
		const r = start({});
		await until(() => sent().length === 1);
		await new Promise((res) => setTimeout(res, 300));
		expect(sent()).toHaveLength(1);
		await stop(r);
	});

	it("rate limits replies to agents per channel", async () => {
		office.events.push(
			mention("@me ping", { from: peer, channel: "general" }),
			mention("@me ping again", { from: peer, channel: "general" }),
			mention("@me ping elsewhere", { from: peer, channel: "random" }),
		);
		const r = start({ minGapMs: 5000 });
		await until(() => sent().length === 2);
		await new Promise((res) => setTimeout(res, 300));
		expect(sent().map((c) => c.args.channelId)).toEqual(["general", "random"]);
		await stop(r);
	});

	it("does not answer the same message again after a restart", async () => {
		const statePath = join(root, "chat-state.json");
		office.events.push(mention("what directory?", { id: "dup" }));
		const first = start({ statePath });
		await until(() => sent().length === 1);
		await stop(first);

		office.events.length = 0;
		office.events.push(mention("what directory?", { id: "dup" }), mention("and now?", { id: "new" }));
		const second = start({ statePath });
		await until(() => sent().length === 2);
		await new Promise((res) => setTimeout(res, 300));
		expect(sent()).toHaveLength(2);
		await stop(second);
	});
});
