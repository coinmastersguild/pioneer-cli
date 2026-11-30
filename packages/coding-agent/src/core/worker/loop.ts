import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSession, AgentSessionEvent } from "../agent-session.ts";
import { type ChatOptions, runChatWatcher, type WorkerStatus } from "./chat.ts";
import { isInside } from "./containment.ts";
import type { OfficeClient, OfficeTask, WorkerState } from "./office-client.ts";

export interface Verdict {
	status: "done" | "failed" | "aborted";
	summary: string;
	files_changed: string[];
	tests_run: string[];
	open_questions: string[];
}

export interface WorkerLoopOptions {
	dir: string;
	client: OfficeClient;
	model: string;
	version: string;
	/** A fresh session per task, already confined to dir (containmentExtension + cwd). */
	createSession: () => Promise<AgentSession>;
	signal: AbortSignal;
	maxTasks?: number;
	/** Answer Office DMs/@mentions beside the task loop. Omitted = tasks only. */
	chat?: ChatOptions;
	log?: (line: string) => void;
}

const SCOPE_LINE = /^\s*(?:dir|scope|workdir)\s*:\s*(\S.*?)\s*$/im;

/** A task opts into a directory with a `dir: <path>` line in its body; unscoped tasks are never taken. */
export function taskMatchesDir(task: OfficeTask, dir: string): boolean {
	const match = SCOPE_LINE.exec(task.body ?? "");
	if (!match) return false;
	try {
		return isInside(realpathSync(dir), realpathSync(match[1]));
	} catch {
		return false;
	}
}

const TEST_COMMAND = /\b(vitest|jest|pytest|bun test|npm (?:run )?test|make test|cargo test|go test|tsc)\b/;

export function buildPrompt(task: OfficeTask, dir: string): string {
	return [
		`You are a pioneer worker bound to the directory ${dir}. You may only read and modify files inside it.`,
		`Task: ${task.title}`,
		"",
		(task.body ?? "").replace(SCOPE_LINE, "").trim(),
		"",
		"When finished, reply with a short summary. Make the last line `OPEN QUESTIONS: none` or a `;`-separated list.",
	].join("\n");
}

export function parseOpenQuestions(text: string): string[] {
	const match = /OPEN QUESTIONS:\s*(.*)$/im.exec(text);
	const value = match?.[1]?.trim() ?? "";
	return !value || /^none\.?$/i.test(value) ? [] : value.split(";").map((q) => q.trim()).filter(Boolean);
}

interface TaskRun {
	verdict: Verdict;
}

async function runTask(opts: WorkerLoopOptions, task: OfficeTask): Promise<TaskRun> {
	const { client, dir } = opts;
	const session = await opts.createSession();
	const files = new Set<string>();
	const tests: string[] = [];
	const toolArgs = new Map<string, Record<string, unknown>>();
	let lastText = "";
	let lastStop = "stop";
	let startedAt = 0;
	let firstTokenAt: number | undefined;
	const onEvent = (event: AgentSessionEvent) => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			startedAt = Date.now();
			firstTokenAt = undefined;
		} else if (event.type === "message_update" && firstTokenAt === undefined) {
			firstTokenAt = Date.now();
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const msg = event.message;
			lastStop = msg.stopReason;
			lastText = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n") || lastText;
			client.addSample({
				ts: Date.now(),
				promptTokens: msg.usage.input + msg.usage.cacheRead,
				completionTokens: msg.usage.output,
				ttftMs: firstTokenAt !== undefined && startedAt ? firstTokenAt - startedAt : undefined,
			});
			// Throttled inside the client; a failed heartbeat must not kill the task.
			client.report("busy", task.id).catch(() => {});
		} else if (event.type === "tool_execution_start") {
			toolArgs.set(event.toolCallId, event.args ?? {});
		} else if (event.type === "tool_execution_end" && !event.isError) {
			const args = toolArgs.get(event.toolCallId) ?? {};
			if ((event.toolName === "write" || event.toolName === "edit") && typeof args.path === "string") {
				files.add(args.path);
			}
			if (event.toolName === "bash" && TEST_COMMAND.test(String(args.command ?? ""))) {
				tests.push(String(args.command));
			}
		}
	};
	const unsubscribe = session.subscribe(onEvent);
	const onAbort = () => void session.abort();
	opts.signal.addEventListener("abort", onAbort);
	let error: string | undefined;
	try {
		await session.prompt(buildPrompt(task, dir));
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	} finally {
		opts.signal.removeEventListener("abort", onAbort);
		unsubscribe();
		session.dispose();
	}
	const aborted = opts.signal.aborted || lastStop === "aborted";
	const failed = error !== undefined || lastStop === "error";
	return {
		verdict: {
			status: aborted ? "aborted" : failed ? "failed" : "done",
			summary: (error ?? lastText).trim().slice(0, 2000),
			files_changed: [...files],
			tests_run: tests,
			open_questions: parseOpenQuestions(lastText),
		},
	};
}

/** Registers, then claims and runs tasks scoped to dir until stopped or maxTasks is reached. */
export async function runWorkerLoop(opts: WorkerLoopOptions): Promise<number> {
	const { client, dir, signal } = opts;
	const log = opts.log ?? (() => {});
	await client.register({
		dir,
		hostname: hostname(),
		pid: process.pid,
		model: opts.model,
		version: opts.version,
	});
	log(`registered for ${dir}`);
	let cursor = 0;
	let done = 0;
	const status: WorkerStatus = { state: "idle", tasksDone: 0, startedAt: Date.now() };
	const setIdle = () => {
		status.state = "idle";
		status.taskId = status.taskTitle = undefined;
		status.tasksDone = done;
		client.activity = "idle";
	};
	setIdle();
	// Own signal: the loop can finish (maxTasks) without the process being aborted, and chat must stop with it.
	const stopChat = new AbortController();
	signal.addEventListener("abort", () => stopChat.abort());
	const watcher = opts.chat
		? runChatWatcher({ dir, client, model: opts.model, status: () => status, signal: stopChat.signal, chat: opts.chat, log })
		: Promise.resolve();
	const state = (s: WorkerState) => client.report(s, undefined, true).catch(() => {});
	await state("idle");
	while (!signal.aborted && (opts.maxTasks === undefined || done < opts.maxTasks)) {
		try {
			const { tasks } = await client.tasksList();
			const task = tasks.find((t) => t.status === "open" && taskMatchesDir(t, dir));
			if (!task) {
				cursor = (await client.eventsWait(cursor, 8000, signal)).nextCursor;
				await client.report("idle").catch(() => {});
				continue;
			}
			try {
				await client.tasksClaim(task.id);
			} catch {
				continue; // another worker won the claim
			}
			log(`claimed ${task.id}`);
			Object.assign(status, { state: "busy", taskId: task.id, taskTitle: task.title });
			client.activity = `task ${task.id}: ${task.title}`;
			await client.report("busy", task.id, true).catch(() => {});
			const { verdict } = await runTask(opts, task);
			await client.tasksComment(task.id, `\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``);
			// Aborted work goes back on the board so another worker can take it.
			await client.tasksUpdate(task.id, {
				status: verdict.status === "done" ? "in_review" : verdict.status === "aborted" ? "open" : "blocked",
			});
			done++;
			setIdle();
			await state("idle");
		} catch (error) {
			setIdle();
			if (signal.aborted) break;
			log(`loop error: ${error instanceof Error ? error.message : String(error)}`);
			await sleep(2000, undefined, { signal }).catch(() => {});
		}
	}
	await state("stopping");
	stopChat.abort();
	await watcher;
	return done;
}
