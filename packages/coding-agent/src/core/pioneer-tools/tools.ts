/**
 * Local Pioneer tools (SPEC-059 M1). They read files on this machine so file contents reach
 * Pioneer without passing through Claude; Claude sends paths and gets short answers back.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { AnalyticQuestion } from "../pioneer-analytic/client.ts";
import { rankLexically } from "../pioneer-analytic/retrieval.ts";
import { buildCodeCandidates, type TextFile } from "../pioneer-analytic/triage.ts";
import type { PioneerEngines } from "./engines.ts";
import { describeJob, getJob, startJob } from "./workers.ts";

const MAX_TASKS = 64;
const MAX_PARALLEL = 16;

const MAX_FILE_CHARS = 200_000;
const MAX_INFERENCE_CHARS = 600_000; // ~150k tokens, under the 262k `default` window
const MAX_ANALYTIC_CHARS = 48_000; // Analytics bodies are capped at 64 KiB
// Beast's Analytics backend runs out of GPU memory on ~10k-token requests even though Alpha
// advertises 16k, so find keeps each call to ~3k tokens.
const FIND_CANDIDATES = 12;
const FIND_EXCERPT_CHARS = 700;
// Files that must never leave the machine, even inside the project.
const SECRET_PATH = /(^|\/)(\.env(\.[^/]*)?|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa)[^/]*|[^/]*\.(pem|key|p12|pfx))$/i;

export interface ToolResult {
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

const text = (value: string, isError = false): ToolResult => ({
	content: [{ type: "text", text: value }],
	...(isError ? { isError } : {}),
});

/** Resolve a path inside `root` (symlinks included) and refuse secret-looking files. */
export function projectFile(root: string, path: string): string {
	const realRoot = realpathSync(root);
	const full = realpathSync(resolve(realRoot, path));
	const rel = relative(realRoot, full);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${path} is outside the project`);
	if (SECRET_PATH.test(rel)) throw new Error(`${path} looks like a secret and is never sent to Pioneer`);
	if (!statSync(full).isFile()) throw new Error(`${path} is not a file`);
	return full;
}

function readFiles(root: string, paths: unknown, budget: number, numbered = false): { body: string; count: number } {
	if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string"))
		throw new Error("paths must be an array of strings");
	let body = "";
	for (const path of paths as string[]) {
		const content = readFileSync(projectFile(root, path), "utf8").slice(0, MAX_FILE_CHARS);
		const shown = numbered
			? content
					.split("\n")
					.map((line, i) => `${i + 1}: ${line}`)
					.join("\n")
			: content;
		body += `<file path="${path}">\n${shown}\n</file>\n`;
		if (body.length > budget) throw new Error(`files exceed ${budget.toLocaleString()} characters; pass fewer paths`);
	}
	return { body, count: paths.length };
}

function listProjectFiles(root: string): string[] {
	return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: root,
		maxBuffer: 64 * 1024 * 1024,
	})
		.toString("utf8")
		.split("\0")
		.filter((path) => path && !SECRET_PATH.test(path));
}

const footer = (r: { model: string; inputTokens?: number; outputTokens?: number }, files: number) =>
	`\n\n— Pioneer ${r.model} · ${r.inputTokens ?? "?"} in / ${r.outputTokens ?? "?"} out tokens${files ? ` · read ${files} file(s) for you` : ""}`;

export const TOOL_DEFINITIONS = [
	{
		name: "pioneer_inference",
		description:
			"Send a self-contained task to Pioneer's hosted model and get text back, billed to Pioneer credits instead of Claude tokens. Pass `paths` to have it read project files directly (their contents never enter this conversation). Use for summaries, explanations, drafts, boilerplate and first-pass reviews; check what it returns.",
		inputSchema: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "The task or question." },
				paths: {
					type: "array",
					items: { type: "string" },
					description: "Project files to include, relative to the project root.",
				},
				context: { type: "string", description: "Optional extra text to work on." },
				system: { type: "string", description: "Optional system instruction, e.g. output format." },
				max_tokens: { type: "integer", minimum: 1, maximum: 16384 },
			},
			required: ["prompt"],
			additionalProperties: false,
		},
	},
	{
		name: "pioneer_read",
		description:
			"Answer a question about specific project files without reading them yourself. Pioneer reads the files and replies with file:line citations. Much cheaper than opening large files.",
		inputSchema: {
			type: "object",
			properties: {
				paths: { type: "array", items: { type: "string" }, minItems: 1 },
				question: { type: "string" },
			},
			required: ["paths", "question"],
			additionalProperties: false,
		},
	},
	{
		name: "pioneer_find",
		description:
			"Find the project files most relevant to a task before reading anything. Ranks every tracked file by keyword match, then Pioneer Analytics scores the best candidates. Returns paths with relevance probabilities.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "What you are looking for, in words that would appear in the code." },
				k: { type: "integer", minimum: 1, maximum: 12, description: "How many paths to return (default 8)." },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "pioneer_analytic",
		description:
			"Typed decisions with no generated text, the cheapest Pioneer call: `choice` (pick one), `score` (ordinal scale), `noul` (probability of yes). Judge `state` text or project `paths`. Batch up to 32 questions in one call.",
		inputSchema: {
			type: "object",
			properties: {
				state: { type: "string", description: "Text to judge." },
				paths: {
					type: "array",
					items: { type: "string" },
					description: "Project files to judge instead of, or as well as, state.",
				},
				questions: {
					type: "object",
					description:
						"Question id → {type, instructions, criteria?}. choice: criteria {option: description}; score: criteria [lowest, …, highest]; noul: no criteria.",
					additionalProperties: { type: "object" },
				},
			},
			required: ["questions"],
			additionalProperties: false,
		},
	},
	{
		name: "pioneer_dispatch",
		description:
			"Run many coding tasks in parallel on Pioneer workers, each a headless coding agent on Pioneer's model in its own git worktree (detached at HEAD; uncommitted changes are not included). Returns a job id at once; poll pioneer_job. Each finished task leaves a patch file you apply with `git apply --3way`. Give a `check` command (e.g. a typecheck or test) and each worker must make it pass, so you only apply green patches. Best for many independent, well-specified edits: one task per file or module, with exact instructions.",
		inputSchema: {
			type: "object",
			properties: {
				tasks: {
					type: "array",
					minItems: 1,
					maxItems: 64,
					items: {
						type: "object",
						properties: {
							prompt: { type: "string", description: "Exact, self-contained instructions for this task." },
							paths: { type: "array", items: { type: "string" }, description: "Files this task should touch." },
						},
						required: ["prompt"],
						additionalProperties: false,
					},
				},
				instructions: { type: "string", description: "Shared instructions prepended to every task." },
				check: {
					type: "string",
					description:
						"Shell command run in each worktree after the worker; non-zero exit fails the task. The task's paths are in $PIONEER_TASK_PATHS (space-separated).",
				},
				parallel: { type: "integer", minimum: 1, maximum: 16, description: "Workers at once (default 8)." },
				repo: {
					type: "string",
					description:
						"Git repo to work in, relative to the project or absolute (e.g. a submodule). Default: the project.",
				},
				thinking: {
					type: "string",
					enum: ["off", "low", "medium", "high"],
					description:
						"Worker reasoning. Default off: fastest, fine for exact mechanical edits; raise it for tasks needing judgment.",
				},
			},
			required: ["tasks"],
			additionalProperties: false,
		},
	},
	{
		name: "pioneer_job",
		description:
			"Status of a pioneer_dispatch job: per task done/failed, check result, diff stat and patch path. Waits up to `wait_seconds` for the job to finish first.",
		inputSchema: {
			type: "object",
			properties: {
				job: { type: "string" },
				wait_seconds: { type: "integer", minimum: 0, maximum: 600, description: "Default 0 (return now)." },
			},
			required: ["job"],
			additionalProperties: false,
		},
	},
] as const;

export async function callTool(
	name: string,
	args: any,
	engines: PioneerEngines,
	root: string,
	signal?: AbortSignal,
): Promise<ToolResult> {
	try {
		switch (name) {
			case "pioneer_inference": {
				if (typeof args?.prompt !== "string" || !args.prompt.trim()) return text("prompt is required", true);
				const files = args.paths ? readFiles(root, args.paths, MAX_INFERENCE_CHARS) : { body: "", count: 0 };
				const material = [files.body, args.context ?? ""].filter(Boolean).join("\n");
				const result = await engines.inference(
					{
						messages: [
							...(args.system ? [{ role: "system" as const, content: String(args.system) }] : []),
							{
								role: "user",
								content: material ? `${args.prompt}\n\n<context>\n${material}</context>` : args.prompt,
							},
						],
						max_tokens: args.max_tokens,
					},
					signal,
				);
				return text(result.text + footer(result, files.count));
			}
			case "pioneer_read": {
				if (typeof args?.question !== "string" || !args.question.trim()) return text("question is required", true);
				const files = readFiles(root, args.paths, MAX_INFERENCE_CHARS, true);
				const result = await engines.inference(
					{
						messages: [
							{
								role: "system",
								content:
									"Answer only from the given files. Cite evidence as path:line. If the files do not answer the question, say so. Be concise.",
							},
							{ role: "user", content: `${files.body}\nQuestion: ${args.question}` },
						],
					},
					signal,
				);
				return text(result.text + footer(result, files.count));
			}
			case "pioneer_find": {
				if (typeof args?.query !== "string" || !args.query.trim()) return text("query is required", true);
				const k = Number.isInteger(args.k) ? Math.min(Math.max(args.k, 1), FIND_CANDIDATES) : 8;
				const files: TextFile[] = [];
				for (const path of listProjectFiles(root)) {
					try {
						const full = projectFile(root, path);
						if (statSync(full).size > 1_000_000) continue;
						files.push({ path, content: readFileSync(full, "utf8").slice(0, 6000) });
					} catch {} // deleted or unreadable: skip
				}
				const candidates = rankLexically(args.query, buildCodeCandidates(files)).slice(0, FIND_CANDIDATES);
				if (candidates.length === 0) return text("No project files to search.");
				// ponytail: one small Analytics call over the top lexical candidates; widen with more calls if recall suffers.
				const questions: Record<string, AnalyticQuestion> = {};
				for (const [i] of candidates.entries()) {
					questions[`c${i}`] = { type: "noul", instructions: `Is candidate ${i} relevant to the task?` };
				}
				const state = [
					{ role: "user", content: `Task: ${args.query.slice(0, 2000)}` },
					...candidates.map((doc, i) => ({
						role: "user",
						content: `Candidate ${i} (${doc.source}):\n${doc.text.slice(0, FIND_EXCERPT_CHARS)}`,
					})),
				];
				let result: Awaited<ReturnType<PioneerEngines["analytic"]>>;
				try {
					result = await engines.analytic(state, questions, signal);
				} catch (error) {
					// Keyword order is still useful; say so instead of failing the call.
					const paths = candidates
						.slice(0, k)
						.map((doc) => `  ${doc.source}`)
						.join("\n");
					return text(
						`${paths}\n\n— keyword ranking only (Pioneer Analytics unavailable: ${error instanceof Error ? error.message : error})`,
					);
				}
				const ranked = candidates
					.map((doc, i) => {
						const answer = result.answers[`c${i}`];
						return { path: doc.source, score: answer?.type === "noul" ? answer.noul : 0 };
					})
					.sort((a, b) => b.score - a.score)
					.slice(0, k);
				const lines = ranked.map((r) => `${r.score.toFixed(2)}  ${r.path}`).join("\n");
				return text(
					`${lines}\n\n— Pioneer Analytics · searched ${files.length} files, scored ${candidates.length} · ${result.creditsCharged ?? "?"} credit(s)`,
				);
			}
			case "pioneer_analytic": {
				if (!args?.questions || typeof args.questions !== "object") return text("questions is required", true);
				const files = args.paths ? readFiles(root, args.paths, MAX_ANALYTIC_CHARS) : { body: "", count: 0 };
				const content = [typeof args.state === "string" ? args.state : "", files.body].filter(Boolean).join("\n");
				if (!content) return text("state or paths is required", true);
				if (content.length > MAX_ANALYTIC_CHARS)
					return text(`state exceeds ${MAX_ANALYTIC_CHARS} characters`, true);
				const result = await engines.analytic([{ role: "user", content }], args.questions, signal);
				return text(
					`${JSON.stringify(result.answers)}\n\n— Pioneer Analytics · ${result.usage?.input_tokens ?? "?"} input tokens · ${result.creditsCharged ?? "?"} credit(s)`,
				);
			}
			case "pioneer_dispatch": {
				const tasks = args?.tasks;
				if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > MAX_TASKS) {
					return text(`tasks must be 1-${MAX_TASKS} items`, true);
				}
				if (tasks.some((t: any) => typeof t?.prompt !== "string" || !t.prompt.trim()))
					return text("every task needs a prompt", true);
				const parallel = Number.isInteger(args.parallel) ? Math.min(Math.max(args.parallel, 1), MAX_PARALLEL) : 8;
				const job = startJob(args.repo ? resolve(root, String(args.repo)) : root, tasks, {
					instructions: args.instructions,
					check: args.check,
					thinking: ["off", "low", "medium", "high"].includes(args.thinking) ? args.thinking : "off",
					parallel,
					runner: engines.runner,
				});
				return text(
					`Started job ${job.id}: ${tasks.length} task(s), ${parallel} at a time, from ${job.base.slice(0, 9)}. Poll pioneer_job.`,
				);
			}
			case "pioneer_job": {
				const job = getJob(String(args?.job ?? ""));
				if (!job) return text(`No job ${args?.job} in this server`, true);
				const wait = Number.isInteger(args.wait_seconds) ? Math.min(Math.max(args.wait_seconds, 0), 600) : 0;
				if (wait > 0) await Promise.race([job.done, new Promise((r) => setTimeout(r, wait * 1000))]);
				return text(describeJob(job));
			}
			default:
				return text(`Unknown tool: ${name}`, true);
		}
	} catch (error) {
		return text(error instanceof Error ? error.message : String(error), true);
	}
}
