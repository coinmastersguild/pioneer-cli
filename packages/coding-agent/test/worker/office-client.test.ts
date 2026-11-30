import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OfficeClient } from "../../src/core/worker/office-client.ts";
import { FakeOffice } from "./fake-office.ts";

let office: FakeOffice;
beforeEach(async () => {
	office = new FakeOffice();
	await office.start();
});
afterEach(() => office.stop());

const info = { dir: "/w", hostname: "h", pid: 1, model: "auto", version: "0" };

describe("OfficeClient", () => {
	it("registers with the bearer key and keeps the session id", async () => {
		const client = new OfficeClient(office.url, "pk_test");
		const res = await client.register(info);
		expect(res).toEqual({ workerId: "w1", reportIntervalMs: 50 });
		await client.tasksList();
		expect(office.calls.every((c) => c.auth === "Bearer pk_test")).toBe(true);
		expect(office.calls.map((c) => c.session)).toEqual(["sess-1", "sess-1"]);
	});

	it("parses plain JSON responses too", async () => {
		office.useJson = true;
		const client = new OfficeClient(office.url, "k");
		await client.register(info);
		expect((await client.tasksList()).tasks).toEqual([]);
	});

	it("batches samples and sends at most one report per interval", async () => {
		let t = 1000;
		const client = new OfficeClient(office.url, "k", () => t);
		await client.register(info);
		client.addSample({ ts: 1, promptTokens: 10, completionTokens: 5 });
		client.addSample({ ts: 2, promptTokens: 10, completionTokens: 7, ttftMs: 120 });
		expect(await client.report("busy", "t1")).toBe(true);
		client.addSample({ ts: 3, promptTokens: 1, completionTokens: 1 });
		expect(await client.report("busy", "t1")).toBe(false);
		t += 60;
		expect(await client.report("idle")).toBe(true);
		const reports = office.named("workers_report");
		expect(reports).toHaveLength(2);
		expect(reports[0].args.samples).toHaveLength(2);
		expect(reports[0].args).toMatchObject({ workerId: "w1", state: "busy", taskId: "t1" });
		expect(reports[1].args.samples).toHaveLength(1);
	});

	it("force bypasses the interval (stopping must always be delivered)", async () => {
		const client = new OfficeClient(office.url, "k", () => 5);
		await client.register(info);
		await client.report("idle");
		expect(await client.report("stopping", undefined, true)).toBe(true);
	});

	it("wraps the existing task and event tools", async () => {
		office.tasks.push({ id: "a", title: "T", body: "", status: "open" });
		const client = new OfficeClient(office.url, "k");
		await client.register(info);
		await client.tasksClaim("a");
		await client.tasksComment("a", "hi");
		await client.tasksUpdate("a", { status: "in_review" });
		const ev = await client.eventsWait(3, 100);
		expect(ev.nextCursor).toBe(4);
		expect(office.named("tasks_claim")[0].args).toEqual({ id: "a" });
		expect(office.named("tasks_comment")[0].args).toEqual({ taskId: "a", body: "hi" });
		expect(office.named("tasks_update")[0].args).toEqual({ id: "a", status: "in_review" });
		expect(office.named("events_wait")[0].args).toEqual({ cursor: 3, timeoutMs: 100 });
	});
});
