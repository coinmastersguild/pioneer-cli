import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkToolCall, resolveInside } from "../../src/core/worker/containment.ts";

let root: string;
let dir: string;
let outside: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "contain-")));
	dir = join(root, "work");
	outside = join(root, "secret");
	mkdirSync(dir);
	mkdirSync(outside);
	writeFileSync(join(outside, "key"), "k");
	mkdirSync(join(dir, "src"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("resolveInside", () => {
	it("allows existing and not-yet-existing paths inside", () => {
		expect(resolveInside(dir, join(dir, "src")).ok).toBe(true);
		expect(resolveInside(dir, join(dir, "new/deep/file.ts")).ok).toBe(true);
		expect(resolveInside(dir, dir).ok).toBe(true);
	});

	it("rejects ../ traversal and absolute outside paths", () => {
		expect(resolveInside(dir, join(dir, "../secret/key")).ok).toBe(false);
		expect(resolveInside(dir, join(outside, "key")).ok).toBe(false);
		expect(resolveInside(dir, root).ok).toBe(false);
	});

	it("rejects a sibling whose name only shares the dir prefix", () => {
		mkdirSync(`${dir}-evil`);
		expect(resolveInside(dir, join(`${dir}-evil`, "x")).ok).toBe(false);
	});

	it("rejects a symlink inside dir that points out, even for new files beneath it", () => {
		symlinkSync(outside, join(dir, "link"));
		expect(resolveInside(dir, join(dir, "link/key")).ok).toBe(false);
		expect(resolveInside(dir, join(dir, "link/newfile")).ok).toBe(false);
	});

	it("rejects a dangling symlink pointing outside", () => {
		symlinkSync(join(outside, "nope"), join(dir, "dangling"));
		expect(resolveInside(dir, join(dir, "dangling")).ok).toBe(false);
	});

	it("allows a nested symlink that points back inside", () => {
		symlinkSync(join(dir, "src"), join(dir, "alias"));
		const res = resolveInside(dir, join(dir, "alias/a.ts"));
		expect(res).toEqual({ ok: true, real: join(dir, "src/a.ts") });
	});
});

describe("checkToolCall", () => {
	it("allows relative paths and the default cwd", () => {
		expect(checkToolCall("read", { path: "src/a.ts" }, dir)).toBeUndefined();
		expect(checkToolCall("ls", {}, dir)).toBeUndefined();
		expect(checkToolCall("write", { path: "new.txt", content: "x" }, dir)).toBeUndefined();
	});

	it.each(["read", "write", "edit", "grep", "find", "ls"])("blocks ../ and absolute outside for %s", (tool) => {
		expect(checkToolCall(tool, { path: "../secret/key" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall(tool, { path: join(outside, "key") }, dir)).toMatch(/^Blocked/);
	});

	it("blocks ~ because it expands to the home directory", () => {
		expect(checkToolCall("read", { path: "~/.ssh/id_rsa" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("ls", { path: "~" }, dir)).toContain(realpathSync(homedir()));
	});

	it("blocks a symlink escape through a tool path", () => {
		symlinkSync(outside, join(dir, "link"));
		expect(checkToolCall("edit", { path: "link/key" }, dir)).toMatch(/^Blocked/);
	});

	it("blocks globs that climb out of the search root", () => {
		expect(checkToolCall("find", { pattern: "../**/*.ts" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("grep", { pattern: "x", glob: "/etc/*" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("find", { pattern: "**/*.ts" }, dir)).toBeUndefined();
	});

	it("ignores tools that take no path", () => {
		expect(checkToolCall("tasks_list", { path: "/etc/passwd" }, dir)).toBeUndefined();
	});

	it("bash: rejects obvious outside paths, allows inside work and system tools", () => {
		expect(checkToolCall("bash", { command: "cat /etc/hosts" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("bash", { command: "echo x > ../sibling" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("bash", { command: "cat ~/.ssh/id_rsa" }, dir)).toMatch(/^Blocked/);
		expect(checkToolCall("bash", { command: "ls src && git status && /usr/bin/env true >/dev/null" }, dir)).toBeUndefined();
		expect(checkToolCall("bash", { command: "curl https://example.com/a/b" }, dir)).toBeUndefined();
	});
});
