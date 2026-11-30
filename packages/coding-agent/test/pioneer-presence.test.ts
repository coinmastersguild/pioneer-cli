import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { type PioneerPresenceState, startPioneerPresence } from "../src/core/pioneer-presence.ts";

const directories: string[] = [];
const publishers: ReturnType<typeof startPioneerPresence>[] = [];

afterEach(() => {
	for (const publisher of publishers.splice(0)) publisher.stop();
	vi.useRealTimers();
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "pioneer-presence-test-"));
	directories.push(directory);
	const cwd = join(directory, "project");
	mkdirSync(cwd);
	return { directory, cwd, stateDirectory: join(directory, "core") };
}

function records(stateDirectory: string): Record<string, unknown>[] {
	return readdirSync(join(stateDirectory, "cli-sessions"))
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(join(stateDirectory, "cli-sessions", name), "utf8")));
}

test("publishes a private canonical session without Core credentials or conversation content", () => {
	const { directory, cwd, stateDirectory } = fixture();
	const alias = join(directory, "alias");
	symlinkSync(cwd, alias);
	const before = Date.now() - process.uptime() * 1000;
	const publisher = startPioneerPresence(
		() => ({ cwd: alias, sessionId: "session-one", name: "Build tools", state: "idle" }),
		{ stateDirectory, lifecycle: false },
	);
	publishers.push(publisher);
	const [record] = records(stateDirectory);
	expect(record).toEqual({
		schemaVersion: 1,
		instanceId: expect.stringMatching(/^[0-9a-f-]{36}$/),
		pid: process.pid,
		startedAt: expect.any(String),
		updatedAt: expect.any(String),
		cwd: realpathSync(cwd),
		sessionId: "session-one",
		name: "Build tools",
		state: "idle",
	});
	expect(Math.abs(Date.parse(String(record.startedAt)) - before)).toBeLessThan(100);
	const path = join(stateDirectory, "cli-sessions");
	expect(statSync(path).mode & 0o777).toBe(0o700);
	expect(statSync(join(path, readdirSync(path)[0])).mode & 0o777).toBe(0o600);
	publisher.stop();
	expect(records(stateDirectory)).toEqual([]);
});

test("heartbeats follow replaced sessions, directories and activity without retaining the old root", () => {
	vi.useFakeTimers();
	const { directory, cwd, stateDirectory } = fixture();
	const nextCwd = join(directory, "next-project");
	mkdirSync(nextCwd);
	let current: PioneerPresenceState = { cwd, sessionId: "session-one", state: "idle" };
	const publisher = startPioneerPresence(() => current, { stateDirectory, lifecycle: false });
	publishers.push(publisher);
	const [initial] = records(stateDirectory);
	current = { cwd: nextCwd, sessionId: "session-two", name: "Follow-up", state: "working" };
	vi.advanceTimersByTime(2000);
	const [updated] = records(stateDirectory);
	expect(updated).toMatchObject({
		instanceId: initial.instanceId,
		startedAt: initial.startedAt,
		cwd: realpathSync(nextCwd),
		sessionId: "session-two",
		name: "Follow-up",
		state: "working",
	});
	expect(Date.parse(String(updated.updatedAt)) - Date.parse(String(initial.updatedAt))).toBe(2000);
	current = { ...current, state: "idle", name: undefined };
	publisher.refresh();
	expect(records(stateDirectory)[0]).toMatchObject({ state: "idle" });
	expect(records(stateDirectory)[0]).not.toHaveProperty("name");
	publisher.stop();
	vi.advanceTimersByTime(4000);
	expect(records(stateDirectory)).toEqual([]);
});

test("independent sessions in one process do not overwrite each other", () => {
	const { cwd, stateDirectory } = fixture();
	for (const sessionId of ["first", "second"]) {
		publishers.push(
			startPioneerPresence(() => ({ cwd, sessionId, state: "idle" }), { stateDirectory, lifecycle: false }),
		);
	}
	expect(
		records(stateDirectory)
			.map((record) => record.sessionId)
			.sort(),
	).toEqual(["first", "second"]);
	publishers[0].stop();
	expect(records(stateDirectory).map((record) => record.sessionId)).toEqual(["second"]);
});

test("unavailable storage, symlinked registry and missing roots never break the CLI", () => {
	const { directory, cwd, stateDirectory } = fixture();
	writeFileSync(stateDirectory, "not a directory");
	const blocked = startPioneerPresence(() => ({ cwd, sessionId: "one", state: "idle" }), {
		stateDirectory,
		lifecycle: false,
	});
	publishers.push(blocked);
	expect(() => blocked.refresh()).not.toThrow();
	mkdirSync(join(directory, "other"));
	symlinkSync(join(directory, "other"), join(directory, "cli-sessions"));
	const symlinked = startPioneerPresence(() => ({ cwd, sessionId: "two", state: "idle" }), {
		stateDirectory: directory,
		lifecycle: false,
	});
	publishers.push(symlinked);
	expect(readdirSync(join(directory, "other"))).toEqual([]);
	const missing = startPioneerPresence(
		() => ({ cwd: join(directory, "missing"), sessionId: "three", state: "idle" }),
		{ stateDirectory: join(directory, "clean"), lifecycle: false },
	);
	publishers.push(missing);
	expect(() => missing.refresh()).not.toThrow();
});

test.each(["exit", "SIGTERM"])("removes its own presence on %s without keeping the child alive", async (reason) => {
	const { directory, cwd, stateDirectory } = fixture();
	const modulePath = fileURLToPath(new URL("../src/core/pioneer-presence.ts", import.meta.url));
	const script = join(directory, "child.mjs");
	writeFileSync(
		script,
		`import { startPioneerPresence } from ${JSON.stringify(pathToFileURL(modulePath).href)};\nstartPioneerPresence(() => ({cwd: ${JSON.stringify(cwd)}, sessionId: "child", state: "idle"}));\nconsole.log("ready");\n${reason === "exit" ? "process.exit(0);" : "setInterval(() => {}, 1000);"}\n`,
	);
	const child = spawn(process.execPath, [script], {
		env: { ...process.env, PIONEER_AGENT_API_STATE_DIR: stateDirectory },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let errors = "";
	child.stderr.on("data", (chunk) => {
		errors += chunk.toString();
	});
	await new Promise<void>((accept, reject) => {
		child.once("error", reject);
		child.stdout.on("data", () => {
			if (reason === "SIGTERM") child.kill("SIGTERM");
		});
		child.once("exit", (code, signal) => {
			if ((reason === "exit" && code === 0) || (reason === "SIGTERM" && signal === "SIGTERM")) accept();
			else reject(new Error(`Unexpected child exit ${code}/${signal}: ${errors}`));
		});
	});
	expect(records(stateDirectory)).toEqual([]);
});
