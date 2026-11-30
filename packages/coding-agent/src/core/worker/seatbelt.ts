import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";

export interface ProfileOptions {
	/** The worker's directory (realpath). The only place it may write or exec project code. */
	dir: string;
	/** Where the running pioneer is installed; read + exec only. */
	installPrefix: string;
	/** pi session dir for this worker; read + write. */
	sessionDir: string;
	tmpDir: string;
	/** Office MCP URL; its host:port is the only non-Alpha egress. */
	officeHost: string;
	/** Loopback port of the egress proxy that enforces the hostname allowlist (see egress-proxy.ts). */
	proxyPort?: number;
	/** Extra read+exec prefixes (e.g. the node/bun that is running us). */
	extraExec?: string[];
	/** Extra read-only prefixes (e.g. pi agent dir holding auth.json). */
	extraRead?: string[];
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export const ALPHA_HOST = "alpha.pioneers.dev";

/** SBPL string literal; the escapes cover the only two characters that terminate one. */
function lit(value: string): string {
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function real(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/**
 * Install prefix of the running pioneer, derived from its entry file (never a hardcoded repo path).
 * Installed package: the outermost node_modules, so hoisted dependencies are readable. Source checkout:
 * the workspace root that owns the hoisted node_modules.
 */
export function installPrefixOf(entryFile: string): string {
	const file = real(entryFile);
	const marker = `${sep}node_modules${sep}`;
	const idx = file.indexOf(marker);
	if (idx >= 0) return file.slice(0, idx + marker.length - 1);
	let fallback: string | undefined;
	for (let d = dirname(file); dirname(d) !== d; d = dirname(d)) {
		if (!existsSync(join(d, "node_modules"))) continue;
		fallback ??= d;
		try {
			if ("workspaces" in JSON.parse(readFileSync(join(d, "package.json"), "utf8"))) return d;
		} catch {}
	}
	return fallback ?? dirname(dirname(file));
}

/** Directories of the first node/bun/git on PATH, plus the interpreter running us. */
export function resolveToolchain(env: NodeJS.ProcessEnv = process.env): string[] {
	const found = new Set<string>([dirname(real(process.execPath))]);
	for (const name of ["bun", "node", "git"]) {
		for (const entry of (env.PATH ?? "").split(delimiter)) {
			const candidate = join(entry, name);
			if (entry && existsSync(candidate)) {
				found.add(dirname(real(candidate)));
				found.add(entry);
				break;
			}
		}
	}
	return [...found];
}

/** Parse the host[:port] the profile may connect to from an Office URL. */
export function officeEndpoint(officeUrl: string): { host: string; port: string; local: boolean } {
	const url = new URL(officeUrl);
	const port = url.port || (url.protocol === "https:" ? "443" : "80");
	const local = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
	return { host: url.hostname, port, local };
}

export function buildProfile(options: ProfileOptions): string {
	const dir = real(options.dir);
	const home = real(homedir());
	const sessionDir = real(options.sessionDir);
	const tmpDir = real(options.tmpDir);
	const prefix = real(options.installPrefix);
	const exec = [...new Set([dir, prefix, ...resolveToolchain(), ...(options.extraExec ?? [])].map(real))];
	const readOnly = (options.extraRead ?? []).map(real);
	const office = officeEndpoint(options.officeHost);
	// SBPL matches only `localhost` or `*` as a host, so everything but a loopback Office goes via the proxy.
	const egress = [
		...(office.local ? [`localhost:${office.port}`] : []),
		...(options.proxyPort ? [`localhost:${options.proxyPort}`] : []),
	];
	const sub = (p: string) => `(subpath ${lit(p)})`;

	const lines = [
		"(version 1)",
		"(deny default)",
		// Signals/sysctl/mach are what a node runtime needs to start; none of them touch user files.
		"(allow process-fork)",
		"(allow signal (target self))",
		"(allow sysctl-read)",
		"(allow mach-lookup)",
		"(allow ipc-posix-shm)",
		"(allow pseudo-tty)",
		// Directory traversal and stat on any path is needed to realpath into dir; contents stay denied.
		"(allow file-read-metadata)",
		`(allow file-read* ${[
			"/usr/lib",
			"/usr/share",
			"/usr/libexec",
			"/System",
			"/Library/Preferences/Logging",
			"/Library/Apple",
			"/private/etc",
			"/private/var/db/timezone",
			"/private/var/db/dyld",
			"/dev",
			"/opt/homebrew",
			"/usr/local",
			"/usr/bin",
			"/bin",
			"/sbin",
			"/usr/sbin",
			"/Applications/Xcode.app",
			"/Library/Developer/CommandLineTools",
			dir,
			prefix,
			sessionDir,
			tmpDir,
			...exec,
			...readOnly,
		]
			.map(sub)
			.join(" ")})`,
		`(allow file-read* (literal "/") (literal "/private") (literal "/private/var") (literal "/var"))`,
		// Secrets stay unreadable even where a broader allow above (or the user's HOME layout) would admit them.
		`(deny file-read* ${[".ssh", ".aws", ".gnupg", ".config/gh", ".netrc", ".docker", "Library/Keychains", "Library/Cookies"]
			.map((p) => sub(join(home, p)))
			.join(" ")})`,
		`(deny file-read* (regex #"/\\.env($|\\.[^/]*$)"))`,
		// dir is allowed after the dotenv deny on purpose: SBPL is last-match-wins, and the project's own .env is its own.
		`(allow file-read* ${sub(dir)})`,
		`(allow file-write* ${[dir, sessionDir, tmpDir].map(sub).join(" ")} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))`,
		`(allow process-exec ${[...exec, "/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/sbin", "/sbin", "/Library/Developer/CommandLineTools", "/Applications/Xcode.app"].map(sub).join(" ")})`,
		...(egress.length ? [`(allow network-outbound ${egress.map((e) => `(remote ip ${lit(e)})`).join(" ")})`] : []),
	];
	return `${lines.join("\n")}\n`;
}

export interface SandboxedChild {
	exited: Promise<number>;
	kill: (signal?: NodeJS.Signals) => void;
}

/** Run argv under sandbox-exec; inherits stdio so the caller (or test) sees output directly. */
export function runSandboxed(
	profile: string,
	argv: string[],
	env: NodeJS.ProcessEnv,
	opts: { cwd?: string; stdio?: "inherit" | "pipe" } = {},
) {
	const child = spawn(SANDBOX_EXEC, ["-p", profile, ...argv], {
		env,
		cwd: opts.cwd,
		stdio: opts.stdio ?? "inherit",
	});
	const exited = new Promise<number>((resolve) => {
		child.on("close", (code, signal) => resolve(code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 1)));
		child.on("error", () => resolve(127));
	});
	return { child, exited, kill: (signal: NodeJS.Signals = "SIGTERM") => child.kill(signal) };
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
	const map: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
	return map[signal];
}

/**
 * Environment for the sandboxed process. The /usr/bin/git shim goes through xcrun, which writes a cache
 * into the per-user temp dir (outside our write allowlist), so the real toolchain dir goes first on PATH.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv, tmpDir: string): NodeJS.ProcessEnv {
	let developerDir = base.DEVELOPER_DIR;
	if (!developerDir) {
		try {
			developerDir = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
		} catch {
			developerDir = "/Library/Developer/CommandLineTools";
		}
	}
	// The shim still writes its xcrun cache even with DEVELOPER_DIR set; the real binary does not.
	const realTools = join(developerDir, "usr/bin");
	const path = existsSync(realTools) ? `${realTools}${delimiter}${base.PATH ?? ""}` : base.PATH;
	// HOME config (credentials, identity) is deliberately unreadable inside; git treats EPERM as fatal.
	return {
		...base,
		PATH: path,
		TMPDIR: tmpDir,
		DEVELOPER_DIR: developerDir,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
}
