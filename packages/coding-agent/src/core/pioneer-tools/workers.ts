/**
 * Parallel Pioneer workers for `pioneer_dispatch` / `pioneer_job` (SPEC-059).
 * Each task runs a headless `pioneer -p` coding agent on `default` in its own git worktree
 * (detached at HEAD), so workers never touch the caller's checkout. Claude gets back diff
 * stats and patch files to `git apply`, not the work itself.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

export interface WorkerTask {
	prompt: string;
	paths?: string[];
}

export interface TaskState {
	index: number;
	status: "queued" | "running" | "done" | "failed";
	seconds?: number;
	diffstat?: string;
	patch?: string;
	reply?: string;
	check?: "pass" | "fail";
	checkOutput?: string;
}

export interface Job {
	id: string;
	root: string;
	base: string;
	dir: string;
	tasks: TaskState[];
	startedAt: number;
	finishedAt?: number;
	done: Promise<void>;
}

/** Runs one headless worker in `cwd`; resolves with its final reply. */
export type WorkerRunner = (
	cwd: string,
	prompt: string,
	signal: AbortSignal,
	thinking?: string,
) => Promise<{ code: number; output: string }>;

const WORKER_TIMEOUT_MS = 15 * 60_000;
const CHECK_TIMEOUT_MS = 10 * 60_000;
const jobs = new Map<string, Job>();

/** Re-run this same CLI entry point headless, with the key the server already resolved. */
export function cliRunner(apiKey: string): WorkerRunner {
	return (cwd, prompt, signal, thinking = "off") =>
		new Promise((resolve) => {
			const child = spawn(
				process.execPath,
				[
					...process.execArgv,
					process.argv[1],
					"-p",
					"--no-session",
					"--model",
					"pioneer/default",
					"--thinking",
					thinking,
					prompt,
				],
				{ cwd, env: { ...process.env, PIONEER_API_KEY: apiKey }, stdio: ["ignore", "pipe", "pipe"], signal },
			);
			let output = "";
			child.stdout.on("data", (chunk) => {
				output += chunk;
			});
			child.stderr.on("data", (chunk) => {
				output += chunk;
			});
			child.on("error", (error) => resolve({ code: 1, output: `${output}\n${error.message}` }));
			child.on("close", (code) => resolve({ code: code ?? 1, output }));
		});
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }).toString("utf8");

/** Worktrees share the caller's installed dependencies instead of reinstalling them. */
function linkNodeModules(top: string, tree: string) {
	let found: string[] = [];
	try {
		found = execFileSync("find", [top, "-maxdepth", "3", "-name", "node_modules", "-type", "d", "-prune"])
			.toString("utf8")
			.split("\n")
			.filter(Boolean);
	} catch {}
	for (const dir of found) {
		const target = join(tree, relative(top, dir));
		if (existsSync(dirname(target)) && !existsSync(target)) symlinkSync(dir, target);
	}
}

/** The task's paths arrive as PIONEER_TASK_PATHS (space-separated) so one command can check each task. */
function runCheck(cwd: string, command: string, paths: string[] = []): { ok: boolean; output: string } {
	try {
		const output = execFileSync("sh", ["-c", command], {
			env: { ...process.env, PIONEER_TASK_PATHS: paths.join(" ") },
			cwd,
			timeout: CHECK_TIMEOUT_MS,
			stdio: "pipe",
			maxBuffer: 16 * 1024 * 1024,
		});
		return { ok: true, output: output.toString("utf8") };
	} catch (error: any) {
		return {
			ok: false,
			output: `${error.stdout ?? ""}${error.stderr ?? ""}${error.stdout || error.stderr ? "" : error.message}`,
		};
	}
}

const workerPrompt = (task: WorkerTask, instructions?: string, check?: string) =>
	[
		instructions,
		task.prompt,
		task.paths?.length ? `Files to work on: ${task.paths.join(", ")}` : "",
		check ? `Your change must make this command pass; run it to verify before you finish: ${check}` : "",
		"You are one of several parallel workers. Edit only the files your task needs, do not commit, and finish with a short summary of what you changed.",
	]
		.filter(Boolean)
		.join("\n\n");

export function startJob(
	root: string,
	tasks: WorkerTask[],
	options: { instructions?: string; check?: string; thinking?: string; parallel: number; runner: WorkerRunner },
): Job {
	const top = git(root, "rev-parse", "--show-toplevel").trim();
	const base = git(top, "rev-parse", "HEAD").trim();
	const id = randomUUID().slice(0, 8);
	const dir = join(tmpdir(), "pioneer-jobs", id);
	mkdirSync(dir, { recursive: true });
	const states: TaskState[] = tasks.map((_, index) => ({ index, status: "queued" }));
	const controller = new AbortController();

	const runOne = async (state: TaskState) => {
		const tree = join(dir, `w${state.index}`);
		const started = Date.now();
		state.status = "running";
		try {
			git(top, "worktree", "add", "--quiet", "--detach", tree, base);
			linkNodeModules(top, tree);
			const timeout = AbortSignal.any([controller.signal, AbortSignal.timeout(WORKER_TIMEOUT_MS)]);
			const prompt = workerPrompt(tasks[state.index], options.instructions, options.check);
			const { code, output } = await options.runner(tree, prompt, timeout, options.thinking);
			if (options.check) {
				const result = runCheck(tree, options.check, tasks[state.index].paths);
				state.check = result.ok ? "pass" : "fail";
				state.checkOutput = result.output.trim().slice(-400);
			}
			git(tree, "add", "--all", "--", ".", ":(exclude,glob)**/node_modules");
			const patch = git(tree, "diff", "--cached", "--binary");
			state.diffstat = git(tree, "diff", "--cached", "--shortstat").trim() || "no changes";
			if (patch) {
				state.patch = join(dir, `w${state.index}.patch`);
				writeFileSync(state.patch, patch);
			}
			state.reply = output.trim().slice(-600);
			state.status = code === 0 && state.check !== "fail" ? "done" : "failed";
		} catch (error) {
			state.status = "failed";
			state.reply = error instanceof Error ? error.message : String(error);
		} finally {
			state.seconds = Math.round((Date.now() - started) / 1000);
			try {
				git(top, "worktree", "remove", "--force", tree);
			} catch {} // never created
		}
	};

	// ponytail: fixed-size pool over an index counter; no queue library needed.
	let next = 0;
	const lane = async () => {
		while (next < states.length) await runOne(states[next++]);
	};
	const job: Job = {
		id,
		root: top,
		base,
		dir,
		tasks: states,
		startedAt: Date.now(),
		done: Promise.all(Array.from({ length: Math.min(options.parallel, states.length) }, lane)).then(() => {
			job.finishedAt = Date.now();
		}),
	};
	jobs.set(id, job);
	return job;
}

export function getJob(id: string): Job | undefined {
	return jobs.get(id);
}

export function describeJob(job: Job): string {
	const count = (status: TaskState["status"]) => job.tasks.filter((t) => t.status === status).length;
	const elapsed = Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
	const lines = [
		`job ${job.id} · ${job.finishedAt ? "finished" : "running"} · ${elapsed}s · ${count("done")} done, ${count("failed")} failed, ${count("running")} running, ${count("queued")} queued · base ${job.base.slice(0, 9)}`,
	];
	for (const t of job.tasks) {
		if (t.status === "queued" || t.status === "running") continue;
		const check = t.check ? ` · check ${t.check}` : "";
		lines.push(
			`#${t.index} ${t.status}${check} ${t.seconds}s · ${t.diffstat ?? ""}${t.patch ? ` · ${t.patch}` : ""}`,
		);
		if (t.check === "fail") lines.push(`   check: ${(t.checkOutput ?? "").replace(/\s+/g, " ").slice(-300)}`);
		else if (t.status === "failed" || !t.patch) lines.push(`   ${(t.reply ?? "").replace(/\s+/g, " ").slice(-300)}`);
	}
	if (job.finishedAt && job.tasks.some((t) => t.patch)) {
		lines.push(`\nApply in ${job.root}: git apply --3way <patch> (each patch is against ${job.base.slice(0, 9)})`);
	}
	return lines.join("\n");
}
