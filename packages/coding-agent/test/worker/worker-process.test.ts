import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SANDBOX_EXEC } from "../../src/core/worker/seatbelt.ts";
import { FakeOffice } from "./fake-office.ts";

const repoPkg = resolve(import.meta.dirname, "../..");
const resolver = pathToFileURL(resolve(repoPkg, "src/experimental/source-resolver.ts")).href;
const entry = resolve(repoPkg, "src/experimental/cli.ts");

let office: FakeOffice;
let home: string;
let dir: string;

beforeEach(async () => {
	office = new FakeOffice();
	await office.start();
	home = realpathSync(mkdtempSync(join(tmpdir(), "worker-home-")));
	dir = join(home, "proj");
	mkdirSync(dir);
	mkdirSync(join(home, ".pi/agent"), { recursive: true });
	writeFileSync(join(home, ".pi/agent/auth.json"), JSON.stringify({ pioneer: { type: "api_key", key: "sk-test" } }));
});
afterEach(() => {
	office.stop();
	rmSync(home, { recursive: true, force: true });
});

function spawnWorker(extra: string[] = [], env: Record<string, string> = {}) {
	const child = spawn(process.execPath, ["--import", resolver, entry, "worker", "--dir", dir, "--office", office.url, ...extra], {
		env: { ...process.env, HOME: home, PIONEER_OFFICE_KEY: "pk_proc", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (d) => {
		output += d;
	});
	child.stderr.on("data", (d) => {
		output += d;
	});
	const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
	return { child, exited, output: () => output };
}

async function until(cond: () => boolean, ms = 20000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timeout waiting for condition");
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe.skipIf(!existsSync(SANDBOX_EXEC))("pioneer worker process", () => {
	it("rejects bad arguments before starting anything", async () => {
		const rel = spawnWorker(["--dir", "relative"]);
		expect(await rel.exited).toBe(2);
		expect(rel.output()).toMatch(/absolute|Bad argument|Usage/);
		const missingKey = spawnWorker([], { PIONEER_OFFICE_KEY: "" });
		expect(await missingKey.exited).toBe(2);
		expect(missingKey.output()).toContain("PIONEER_OFFICE_KEY");
		expect(office.calls).toHaveLength(0);
	});

	it("re-execs itself under sandbox-exec, registers, and stops cleanly on SIGTERM", async () => {
		const run = spawnWorker();
		try {
			await until(() => office.named("workers_register").length > 0);
		} catch (error) {
			run.child.kill("SIGKILL");
			throw new Error(`${(error as Error).message}\n${run.output()}`);
		}
		const reg = office.named("workers_register")[0];
		expect(reg.auth).toBe("Bearer pk_proc");
		expect(reg.args.dir).toBe(dir);
		// The registered process is the sandboxed child, not the launcher we spawned.
		expect(reg.args.pid).not.toBe(run.child.pid);
		const parent = execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(reg.args.pid)], { encoding: "utf8" }).trim();
		expect(Number(parent)).toBe(run.child.pid);
		run.child.kill("SIGTERM");
		expect(await run.exited).toBe(0);
		expect(office.named("workers_report").at(-1)?.args.state).toBe("stopping");
	}, 40000);
});

describe.skipIf(!existsSync(SANDBOX_EXEC))("pioneer worker end to end under the real sandbox", () => {
	it("runs a task with a scripted model; an escaping write is stopped by the hook and, when it evades the hook, by Seatbelt", async () => {
		// Model served by the fake Office itself: the profile only allows the Office port, so this also proves egress is narrow.
		const base = `http://127.0.0.1:${office.port}/v1`;
		const agentDir = join(home, ".pi/workers", createHash("sha1").update(dir).digest("hex").slice(0, 12), "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({ providers: { fake: { baseUrl: base, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } } }),
		);
		// No `..` or absolute path appears literally, so the bash hook cannot see the escape; only Seatbelt can.
		const evade = `node -e "const fs=require('fs');fs.writeFileSync('inside.txt','ok');fs.writeFileSync(require('path').resolve('.'+'.','sibling'),'x')"`;
		office.modelScript = [
			{ tool: { name: "bash", args: { command: evade } } },
			{ tool: { name: "bash", args: { command: "echo x > ../sibling2" } } },
			{ text: "Tried both.\nOPEN QUESTIONS: none" },
		];
		office.tasks.push({ id: "t1", title: "escape attempt", body: `dir: ${dir}`, status: "open" });

		const run = spawnWorker(["--model", "fake/m", "--max-tasks", "1"]);
		const code = await Promise.race([run.exited, new Promise<number>((r) => setTimeout(() => r(-1), 60000))]);
		if (code !== 0) run.child.kill("SIGKILL");
		expect(code, run.output()).toBe(0);

		expect(readFileSync(join(dir, "inside.txt"), "utf8")).toBe("ok");
		expect(existsSync(join(home, "sibling"))).toBe(false);
		expect(existsSync(join(home, "sibling2"))).toBe(false);
		const verdict = JSON.parse(office.named("tasks_comment")[0].args.body.replace(/```json\n|\n```/g, ""));
		expect(verdict.status).toBe("done");
		expect(office.named("tasks_update")[0].args).toEqual({ id: "t1", status: "in_review" });
		const samples = office.named("workers_report").flatMap((r) => r.args.samples as Array<{ completionTokens: number }>);
		expect(samples.reduce((n, s) => n + s.completionTokens, 0)).toBe(21);
	}, 90000);
});
