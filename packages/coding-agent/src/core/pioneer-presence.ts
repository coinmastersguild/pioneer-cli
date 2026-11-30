import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface PioneerPresenceState {
	cwd: string;
	sessionId: string;
	name?: string;
	state: "idle" | "working";
}

export interface PioneerPresence {
	refresh(): void;
	stop(): void;
}

/** Local project visibility only. Never grants Core tools, captures conversations or performs network requests. */
export function startPioneerPresence(
	readState: () => PioneerPresenceState,
	options: { stateDirectory?: string; lifecycle?: boolean } = {},
): PioneerPresence {
	const instanceId = randomUUID();
	const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
	const directory = join(
		options.stateDirectory ?? process.env.PIONEER_AGENT_API_STATE_DIR ?? join(homedir(), ".pioneer", "agent-api"),
		"cli-sessions",
	);
	const path = join(directory, `${process.pid}-${instanceId}.json`);
	let stopped = false;

	function registryAvailable(): boolean {
		const stat = lstatSync(directory);
		return stat.isDirectory() && !stat.isSymbolicLink() && (!process.getuid || stat.uid === process.getuid());
	}

	function remove(): void {
		try {
			if (registryAvailable()) unlinkSync(path);
		} catch {
			// The private registry may be unavailable or already removed.
		}
	}

	function refresh(): void {
		if (stopped) return;
		let temporaryPath: string | undefined;
		try {
			const current = readState();
			if (
				!isAbsolute(current.cwd) ||
				current.cwd.length > 4096 ||
				!current.sessionId ||
				current.sessionId.length > 200 ||
				/[\u0000-\u001f\u007f]/.test(current.sessionId) ||
				!["idle", "working"].includes(current.state)
			)
				throw new Error("Invalid local session metadata");
			const cwd = realpathSync(current.cwd);
			if (!lstatSync(cwd).isDirectory()) throw new Error("Project directory unavailable");
			const name = current.name
				?.replace(/[\u0000-\u001f\u007f]/g, "")
				.trim()
				.slice(0, 160);
			const record = {
				schemaVersion: 1,
				instanceId,
				pid: process.pid,
				startedAt,
				updatedAt: new Date().toISOString(),
				cwd,
				sessionId: current.sessionId,
				...(name ? { name } : {}),
				state: current.state,
			};
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			if (!registryAvailable()) return;
			chmodSync(directory, 0o700);
			temporaryPath = join(directory, `.${process.pid}-${instanceId}-${randomUUID()}.tmp`);
			writeFileSync(temporaryPath, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
			renameSync(temporaryPath, path);
		} catch {
			remove();
		} finally {
			if (temporaryPath) {
				try {
					unlinkSync(temporaryPath);
				} catch {
					// Atomic rename consumes the temporary file on success.
				}
			}
		}
	}

	const timer = setInterval(refresh, 2000);
	timer.unref();
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const signalHandlers = new Map<NodeJS.Signals, () => void>();

	function stop(): void {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		process.removeListener("exit", stop);
		for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
		remove();
	}

	if (options.lifecycle !== false) {
		process.once("exit", stop);
		for (const signal of signals) {
			const handler = () => {
				// Existing CLI signal handlers decide whether a signal cancels a turn or exits.
				if (process.listenerCount(signal) > 1) return;
				stop();
				process.kill(process.pid, signal);
			};
			signalHandlers.set(signal, handler);
			process.on(signal, handler);
		}
	}
	refresh();
	return { refresh, stop };
}
