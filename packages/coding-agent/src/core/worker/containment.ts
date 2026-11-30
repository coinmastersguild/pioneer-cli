import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveToCwd } from "../tools/path-utils.ts";

export type Containment = { ok: true; real: string } | { ok: false; reason: string };

/** realpath of the nearest existing ancestor, with the not-yet-existing tail re-appended. */
function realpathLoose(target: string, depth = 0): string {
	if (depth > 40) throw Object.assign(new Error("too many symlink levels"), { code: "ELOOP" });
	let existing = target;
	const tail: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(existing), ...tail.reverse());
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// ELOOP/EACCES etc. mean we cannot prove containment, so let the caller reject.
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			// A dangling symlink is ENOENT too, but its target is where a write would land.
			if (lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) {
				const link = resolve(dirname(existing), readlinkSync(existing));
				return join(realpathLoose(link, depth + 1), ...tail.reverse());
			}
			const parent = dirname(existing);
			if (parent === existing) throw error;
			tail.push(basename(existing));
			existing = parent;
		}
	}
}

export function isInside(root: string, real: string): boolean {
	const rel = relative(root, real);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve `target` (already absolute) through symlinks and `..`; ok only if it lands inside `dir`. */
export function resolveInside(dir: string, target: string): Containment {
	try {
		const root = realpathSync(dir);
		const real = realpathLoose(target);
		if (isInside(root, real)) return { ok: true, real };
		return { ok: false, reason: `${target} resolves to ${real}, outside the worker directory ${root}` };
	} catch (error) {
		return { ok: false, reason: `cannot verify ${target} stays inside ${dir}: ${(error as Error).message}` };
	}
}

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
/** A glob can climb out of the search root, which the root check alone would not see. */
function globEscapes(glob: string): boolean {
	return glob.startsWith("/") || glob.startsWith("~") || glob.split(/[\\/]/).includes("..");
}

/** Returns a block reason, or undefined when the call may proceed. */
export function checkToolCall(
	toolName: string,
	input: Record<string, unknown>,
	dir: string,
	/** Where the tool resolves relative paths; the worker runs with cwd === dir, so this is dir unless a host differs. */
	cwd: string = dir,
): string | undefined {
	if (toolName === "bash") return checkBashCommand(String(input.command ?? ""), dir, cwd);
	if (!PATH_TOOLS.has(toolName)) return undefined;
	const raw = input.path;
	// Optional path defaults to cwd (the worker dir); the tools resolve it with the same helper.
	const path = typeof raw === "string" && raw !== "" ? raw : ".";
	const resolved = resolveInside(dir, resolveToCwd(path, cwd));
	if (!resolved.ok) return `Blocked: ${resolved.reason}`;
	const glob = toolName === "grep" ? input.glob : toolName === "find" ? input.pattern : undefined;
	if (typeof glob === "string" && globEscapes(glob)) {
		return `Blocked: glob ${JSON.stringify(glob)} can leave the worker directory`;
	}
	return undefined;
}

/** Read-only toolchain locations that ordinary commands name explicitly (e.g. /usr/bin/env). */
const SYSTEM_PATH = /^\/(?:usr\/(?:bin|lib|share)|bin|sbin|opt\/homebrew\/bin|dev\/(?:null|std(?:in|out|err)))(?:\/|$)/;

/**
 * Defense in depth only: shell quoting makes path parsing unreliable, so the Seatbelt profile is
 * the real boundary. This just rejects the obvious cases early with a readable reason.
 */
export function checkBashCommand(command: string, dir: string, cwd: string = dir): string | undefined {
	const tokens = command.match(/(?<![\w.\-:/])(?:~|\.\.|\/)[^\s"'`;|&<>()]*/g) ?? [];
	for (const token of tokens) {
		const abs = resolveToCwd(token, cwd);
		if (SYSTEM_PATH.test(abs)) continue;
		if (!resolveInside(dir, abs).ok) return `Blocked: shell command references ${token} outside the worker directory`;
	}
	return undefined;
}
