import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ENV_AGENT_DIR, getAgentDir, VERSION } from "./config.ts";
import { createAgentSession } from "./core/sdk.ts";
import { DefaultResourceLoader } from "./core/resource-loader.ts";
import { SessionManager } from "./core/session-manager.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import { sessionChatModel } from "./core/worker/chat.ts";
import { containmentExtension } from "./core/worker/extension.ts";
import { runWorkerLoop } from "./core/worker/loop.ts";
import { OfficeClient } from "./core/worker/office-client.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { startEgressProxy } from "./core/worker/egress-proxy.ts";
import {
	ALPHA_HOST,
	buildProfile,
	installPrefixOf,
	officeEndpoint,
	runSandboxed,
	SANDBOX_EXEC,
	sandboxEnv,
} from "./core/worker/seatbelt.ts";

const USAGE = "Usage: pioneer worker --dir <absolute path> --office <mcp url> [--model <id>] [--max-tasks N]\nThe Office key is read from PIONEER_OFFICE_KEY.";
const SANDBOXED_ENV = "PIONEER_WORKER_SANDBOXED";

export interface WorkerArgs {
	dir: string;
	office: string;
	model: string;
	maxTasks?: number;
}

export function parseWorkerArgs(args: string[]): WorkerArgs {
	const flags = new Map<string, string>();
	for (let i = 0; i < args.length; i += 2) {
		const name = args[i];
		const value = args[i + 1];
		if (!name?.startsWith("--") || value === undefined) throw new Error(`Bad argument ${name ?? ""}\n${USAGE}`);
		flags.set(name, value);
	}
	const dir = flags.get("--dir");
	const office = flags.get("--office");
	if (!dir || !office) throw new Error(USAGE);
	if (!isAbsolute(dir)) throw new Error(`--dir must be an absolute path, got ${dir}`);
	let real: string;
	try {
		real = realpathSync(dir);
	} catch {
		throw new Error(`--dir ${dir} does not exist`);
	}
	if (!statSync(real).isDirectory()) throw new Error(`--dir ${real} is not a directory`);
	new URL(office); // throws on garbage
	const maxTasks = flags.get("--max-tasks");
	if (maxTasks !== undefined && !/^[1-9]\d*$/.test(maxTasks)) throw new Error("--max-tasks must be a positive integer");
	return { dir: real, office, model: flags.get("--model") ?? "auto", maxTasks: maxTasks ? Number(maxTasks) : undefined };
}

/** Per-directory private home: the only pi state the sandboxed worker can write, and the only one it can read. */
function workerHome(dir: string): { agentDir: string; tmpDir: string } {
	const root = join(homedir(), ".pi", "workers", createHash("sha1").update(dir).digest("hex").slice(0, 12));
	const agentDir = join(root, "agent");
	const tmpDir = join(root, "tmp");
	for (const d of [agentDir, join(agentDir, "sessions"), tmpDir]) mkdirSync(d, { recursive: true });
	return { agentDir, tmpDir };
}

/** Give the worker only the pioneer credential, not the rest of the user's auth.json. */
function seedAuth(agentDir: string): void {
	const target = join(agentDir, "auth.json");
	const source = join(homedir(), ".pi", "agent", "auth.json");
	if (existsSync(target) || !existsSync(source)) return;
	try {
		const pioneer = JSON.parse(readFileSync(source, "utf8")).pioneer;
		if (pioneer) writeFileSync(target, JSON.stringify({ pioneer }), { mode: 0o600 });
	} catch {
		// Unparseable auth.json: run without credentials rather than copy every provider's secrets into the worker home.
	}
}

/** Workers start from a blank settings dir, which would apply the 32K default context cap and compact constantly. */
function seedSettings(agentDir: string): void {
	const target = join(agentDir, "settings.json");
	if (existsSync(target)) return;
	const compaction = { enabled: true, maxContextTokens: 131072, reserveTokens: 16384, keepRecentTokens: 24576 };
	writeFileSync(target, JSON.stringify({ compaction }), { mode: 0o600 });
}

async function relaunchSandboxed(args: WorkerArgs, key: string): Promise<number> {
	if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) {
		throw new Error("pioneer worker needs macOS sandbox-exec to confine itself; refusing to run unconfined");
	}
	const { agentDir, tmpDir } = workerHome(args.dir);
	seedAuth(agentDir);
	seedSettings(agentDir);
	const entry = process.argv[1];
	const office = officeEndpoint(args.office);
	const proxy = await startEgressProxy([
		{ host: ALPHA_HOST, port: 443 },
		...(office.local ? [] : [{ host: office.host, port: Number(office.port) }]),
	]);
	const profile = buildProfile({
		dir: args.dir,
		installPrefix: installPrefixOf(entry),
		sessionDir: agentDir,
		tmpDir,
		officeHost: args.office,
		proxyPort: proxy.port,
	});
	const proxyUrl = `http://127.0.0.1:${proxy.port}`;
	const env = sandboxEnv(
		{
			...process.env,
			[SANDBOXED_ENV]: "1",
			[ENV_AGENT_DIR]: agentDir,
			PIONEER_OFFICE_KEY: key,
			HTTP_PROXY: proxyUrl,
			HTTPS_PROXY: proxyUrl,
			ALL_PROXY: proxyUrl,
			NO_PROXY: "127.0.0.1,localhost,::1",
		},
		tmpDir,
	);
	// Same binary, same args: execArgv carries node's --import resolver when running from source.
	const run = runSandboxed(profile, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], env, {
		cwd: args.dir,
	});
	const forward = (signal: NodeJS.Signals) => () => run.kill(signal);
	process.on("SIGTERM", forward("SIGTERM"));
	process.on("SIGINT", forward("SIGINT"));
	try {
		return await run.exited;
	} finally {
		proxy.close();
	}
}

async function runInsideSandbox(args: WorkerArgs, key: string): Promise<number> {
	configureHttpDispatcher(); // routes fetch through HTTPS_PROXY, the only egress the sandbox allows
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(args.dir, agentDir, { projectTrusted: false });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
	const [provider, id] = args.model.includes("/") ? args.model.split("/", 2) : ["pioneer", args.model];
	const model = modelRuntime.getModel(provider, id);
	if (!model) throw new Error(`Model ${provider}/${id} is not available to this worker`);

	const resourceLoader = new DefaultResourceLoader({
		cwd: args.dir,
		agentDir,
		settingsManager,
		extensionFactories: [containmentExtension(args.dir)],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		disabledBuiltinExtensions: ["mcp"],
	});
	await resourceLoader.reload();

	const abort = new AbortController();
	const stop = () => abort.abort();
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);

	const client = new OfficeClient(args.office, key);
	const makeSession = async (tools: string[]) =>
		(
			await createAgentSession({
				cwd: args.dir,
				agentDir,
				modelRuntime,
				model,
				settingsManager,
				resourceLoader,
				sessionManager: SessionManager.create(args.dir, join(agentDir, "sessions")),
				tools,
			})
		).session;
	const done = await runWorkerLoop({
		dir: args.dir,
		client,
		model: `${provider}/${id}`,
		version: VERSION,
		maxTasks: args.maxTasks,
		signal: abort.signal,
		log: (line) => console.error(`[worker] ${line}`),
		createSession: () => makeSession(["read", "bash", "edit", "write", "grep", "find", "ls"]),
		// Chat turns get a read-only tool set and the same containment extension: replying never widens permissions.
		chat: {
			model: sessionChatModel(() => makeSession(["read", "grep", "find", "ls"])),
			statePath: join(agentDir, "chat-state.json"),
		},
	});
	console.error(`[worker] stopped after ${done} task(s)`);
	return 0;
}

export async function runWorkerCommand(argv: string[]): Promise<number> {
	let args: WorkerArgs;
	try {
		args = parseWorkerArgs(argv);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 2;
	}
	const key = process.env.PIONEER_OFFICE_KEY;
	if (!key) {
		console.error("PIONEER_OFFICE_KEY is not set");
		return 2;
	}
	try {
		return process.env[SANDBOXED_ENV] === "1" ? await runInsideSandbox(args, key) : await relaunchSandboxed(args, key);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}
