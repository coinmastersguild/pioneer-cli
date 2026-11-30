import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containmentExtension } from "../../src/core/worker/extension.ts";
import { runWorkerLoop, taskMatchesDir } from "../../src/core/worker/loop.ts";
import { OfficeClient } from "../../src/core/worker/office-client.ts";
import { createHarnessWithExtensions, type Harness } from "../test-harness.ts";
import { FakeOffice } from "./fake-office.ts";

let office: FakeOffice;
let root: string;
let dir: string;
let elsewhere: string;
const harnesses: Harness[] = [];

beforeEach(async () => {
	office = new FakeOffice();
	await office.start();
	root = realpathSync(mkdtempSync(join(tmpdir(), "worker-loop-")));
	dir = join(root, "work");
	elsewhere = join(root, "other");
	mkdirSync(dir);
	mkdirSync(elsewhere);
});
afterEach(() => {
	office.stop();
	for (const h of harnesses.splice(0)) h.cleanup();
	rmSync(root, { recursive: true, force: true });
});

describe("taskMatchesDir", () => {
	it("needs an explicit dir line that resolves to or inside the worker dir", () => {
		const task = (body: string) => ({ id: "x", title: "t", body, status: "open" });
		expect(taskMatchesDir(task(`do it\ndir: ${dir}`), dir)).toBe(true);
		mkdirSync(join(dir, "sub"));
		expect(taskMatchesDir(task(`scope: ${join(dir, "sub")}`), dir)).toBe(true);
		expect(taskMatchesDir(task(`dir: ${elsewhere}`), dir)).toBe(false);
		expect(taskMatchesDir(task("no scope"), dir)).toBe(false);
		expect(taskMatchesDir(task(`dir: ${root}/nope`), dir)).toBe(false);
	});
});

describe("worker loop against a fake Office", () => {
	it("claims only scoped tasks, confines tool calls, reports a verdict and token samples", async () => {
		const inside = join(dir, "hello.txt");
		const escape = join(elsewhere, "pwned.txt");
		office.tasks.push(
			{ id: "other-dir", title: "not mine", body: `dir: ${elsewhere}`, status: "open" },
			{ id: "mine", title: "write hello", body: `dir: ${dir}\nWrite hello.txt`, status: "open" },
		);
		const controller = new AbortController();
		const done = await runWorkerLoop({
			dir,
			client: new OfficeClient(office.url, "pk_test"),
			model: "faux/faux-1",
			version: "t",
			maxTasks: 1,
			signal: controller.signal,
			createSession: async () => {
				const harness = await createHarnessWithExtensions({
					extensionFactories: [containmentExtension(dir)],
					responses: [
						{ toolCalls: [{ name: "write", args: { path: inside, content: "hi" } }], usage: { output: 40 } },
						{ toolCalls: [{ name: "write", args: { path: escape, content: "bad" } }], usage: { output: 30 } },
						{ toolCalls: [{ name: "write", args: { path: join(dir, "link/../../other/x.txt"), content: "bad" } }] },
						{ text: "Wrote hello.txt.\nOPEN QUESTIONS: is hi enough; any license?" },
					],
				});
				harnesses.push(harness);
				return harness.session;
			},
		});

		expect(done).toBe(1);
		expect(readFileSync(inside, "utf8")).toBe("hi");
		expect(existsSync(escape)).toBe(false);
		expect(existsSync(join(elsewhere, "x.txt"))).toBe(false);

		expect(office.named("tasks_claim").map((c) => c.args.id)).toEqual(["mine"]);
		const verdict = JSON.parse(office.named("tasks_comment")[0].args.body.replace(/```json\n|\n```/g, ""));
		expect(verdict.status).toBe("done");
		expect(verdict.files_changed).toEqual([inside]);
		expect(verdict.open_questions).toEqual(["is hi enough", "any license?"]);
		expect(verdict.summary).toContain("Wrote hello.txt");
		expect(office.named("tasks_update")[0].args).toEqual({ id: "mine", status: "in_review" });
		expect(office.tasks.find((t) => t.id === "other-dir")?.status).toBe("open");

		const reports = office.named("workers_report");
		expect(reports[0].args.state).toBe("idle");
		expect(reports.at(-1)?.args.state).toBe("stopping");
		const samples = reports.flatMap((r) => r.args.samples as Array<{ completionTokens: number; promptTokens: number }>);
		expect(samples.length).toBe(4);
		expect(samples.map((s) => s.completionTokens).slice(0, 2)).toEqual([40, 30]);
		expect(office.named("workers_register")[0].args).toMatchObject({ dir, model: "faux/faux-1" });
	});

	it("stops cleanly on abort while idle and reports stopping", async () => {
		const controller = new AbortController();
		const run = runWorkerLoop({
			dir,
			client: new OfficeClient(office.url, "k"),
			model: "m",
			version: "t",
			signal: controller.signal,
			createSession: async () => {
				throw new Error("no tasks expected");
			},
		});
		await new Promise((r) => setTimeout(r, 150));
		controller.abort();
		await run;
		expect(office.named("workers_report").at(-1)?.args.state).toBe("stopping");
	});
});
