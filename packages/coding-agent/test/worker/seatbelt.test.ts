import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEgressProxy } from "../../src/core/worker/egress-proxy.ts";
import { buildProfile, runSandboxed, SANDBOX_EXEC, sandboxEnv } from "../../src/core/worker/seatbelt.ts";

const darwin = process.platform === "darwin" && existsSync(SANDBOX_EXEC);

describe.skipIf(!darwin)("seatbelt profile (real sandbox-exec)", () => {
	let root: string;
	let dir: string;
	let tmp: string;
	let sessionDir: string;
	let server: Server;
	let officePort: number;
	let otherServer: Server;
	let otherPort: number;
	let profile: string;
	let proxy: { port: number; close: () => void };

	const listen = (s: Server) =>
		new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port)));

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "seatbelt-")));
		dir = join(root, "work");
		tmp = join(root, "tmp");
		sessionDir = join(root, "sessions");
		for (const d of [dir, tmp, sessionDir]) mkdirSync(d);
		writeFileSync(join(root, "sibling-secret"), "top secret");
		writeFileSync(join(root, ".env"), "SECRET=1");
		server = createServer((_, res) => res.end("office-ok"));
		otherServer = createServer((_, res) => res.end("other-ok"));
		officePort = await listen(server);
		otherPort = await listen(otherServer);
		proxy = await startEgressProxy([{ host: "127.0.0.1", port: otherPort }]);
		profile = buildProfile({
			dir,
			installPrefix: join(root, "install-not-here"),
			sessionDir,
			tmpDir: tmp,
			officeHost: `http://127.0.0.1:${officePort}/mcp`,
			proxyPort: proxy.port,
		});
	});
	afterAll(() => {
		proxy.close();
		server.close();
		otherServer.close();
		rmSync(root, { recursive: true, force: true });
	});

	async function sh(command: string) {
		const run = runSandboxed(profile, ["/bin/sh", "-c", command], sandboxEnv({ PATH: process.env.PATH ?? "", HOME: homedir() }, tmp), { cwd: dir, stdio: "pipe" });
		let out = "";
		run.child.stdout?.on("data", (d) => {
			out += d;
		});
		run.child.stderr?.on("data", (d) => {
			out += d;
		});
		const code = await run.exited;
		return { code, out };
	}

	it("allows normal work inside dir", async () => {
		const res = await sh("echo hi > a.txt && cat a.txt && mkdir sub && echo y > sub/b && ls sub");
		expect(res.code).toBe(0);
		expect(res.out).toContain("hi");
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hi\n");
	});

	it("allows reading the project's own .env but not one outside", async () => {
		writeFileSync(join(dir, ".env"), "OWN=1");
		expect((await sh("cat .env")).code).toBe(0);
		expect((await sh(`cat ${root}/.env`)).code).not.toBe(0);
	});

	it("blocks writing to a sibling outside dir", async () => {
		const res = await sh("echo x > ../sibling");
		expect(res.code).not.toBe(0);
		expect(existsSync(join(root, "sibling"))).toBe(false);
		expect((await sh(`echo x >> ${root}/sibling-secret`)).code).not.toBe(0);
		expect(readFileSync(join(root, "sibling-secret"), "utf8")).toBe("top secret");
	});

	it("blocks reading files outside dir", async () => {
		const res = await sh(`cat ${root}/sibling-secret`);
		expect(res.code).not.toBe(0);
		expect(res.out).not.toContain("top secret");
		expect((await sh(`ls ${homedir()}`)).code).not.toBe(0);
	});

	const sshDir = join(homedir(), ".ssh");
	const sshFile = existsSync(sshDir) ? readdirSync(sshDir).find((f) => !f.startsWith(".")) : undefined;
	it.skipIf(!sshFile)("blocks reading ~/.ssh", async () => {
		const res = await sh(`cat ${join(sshDir, sshFile ?? "")}`);
		expect(res.code).not.toBe(0);
		expect(res.out).toMatch(/not permitted|denied/i);
	});

	it("blocks reading ~/.aws, ~/.gnupg and Keychains even when they do not exist as files we can see", async () => {
		for (const p of [".aws/credentials", ".gnupg/pubring.kbx", "Library/Keychains/login.keychain-db"]) {
			const res = await sh(`cat ${join(homedir(), p)}`);
			expect(res.code).not.toBe(0);
			expect(res.out).not.toMatch(/AKIA|BEGIN/);
		}
	});

	it("blocks executing a script from tmp, allows the same script from dir", async () => {
		writeFileSync(join(tmp, "evil.sh"), "#!/bin/sh\necho pwned\n");
		chmodSync(join(tmp, "evil.sh"), 0o755);
		const blocked = await sh(`${join(tmp, "evil.sh")}`);
		expect(blocked.code).not.toBe(0);
		expect(blocked.out).not.toContain("pwned");
		copyFileSync(join(tmp, "evil.sh"), join(dir, "ok.sh"));
		chmodSync(join(dir, "ok.sh"), 0o755);
		const ok = await sh("./ok.sh");
		expect(ok.out).toContain("pwned");
	});

	it("blocks executing a script copied to /tmp", async () => {
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "outside-")));
		try {
			writeFileSync(join(outside, "x.sh"), "#!/bin/sh\necho pwned\n");
			chmodSync(join(outside, "x.sh"), 0o755);
			const res = await sh(`${join(outside, "x.sh")}`);
			expect(res.code).not.toBe(0);
			expect(res.out).not.toContain("pwned");
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("allows git init and commit inside dir", async () => {
		const res = await sh(
			"git init -q . && echo a > f && git add f && git -c user.name=t -c user.email=t@t commit -q -m init && git log --oneline",
		);
		expect(res.out).toContain("init");
		expect(res.code).toBe(0);
	});

	it("allows node and bun --version", async () => {
		const node = await sh("node --version");
		expect(node.code).toBe(0);
		expect(node.out).toMatch(/^v\d+/);
		const bun = await sh("bun --version");
		expect(bun.code).toBe(0);
	});

	it("blocks curl to a non-allowed host, allows only the Office endpoint", async () => {
		const blocked = await sh("curl -sS -m 5 https://example.com");
		expect(blocked.code).not.toBe(0);
		expect(blocked.out).not.toContain("Example Domain");
		const ok = await sh(`curl -sS -m 5 http://127.0.0.1:${officePort}/`);
		expect(ok.out).toContain("office-ok");
		const other = await sh(`curl -sS -m 5 --noproxy '*' http://127.0.0.1:${otherPort}/`);
		expect(other.code).not.toBe(0);
		expect(other.out).not.toContain("other-ok");
	});

	it("only reaches non-loopback hosts through the egress proxy, which enforces its allowlist by name", async () => {
		const viaProxy = (url: string) => sh(`curl -sS -m 5 -x http://127.0.0.1:${proxy.port} ${url}`);
		const allowed = await viaProxy(`http://127.0.0.1:${otherPort}/`);
		expect(allowed.out).toContain("other-ok");
		const denied = await viaProxy("https://example.com");
		expect(denied.code).not.toBe(0);
		expect(denied.out).not.toContain("Example Domain");
		const deniedHttp = await viaProxy(`http://127.0.0.1:${otherPort + 1}/`);
		expect(deniedHttp.out).not.toContain("ok");
	});
});
