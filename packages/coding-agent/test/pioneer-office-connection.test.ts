import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

// SPEC-052: actual Office self contract has no companyId/companyName fields.
vi.mock("@earendil-works/pi-mcp", () => ({
	McpClient: class {
		async connect() {}
		async close() {}
		async callTool(name: string, _args: unknown, options: { signal: AbortSignal }) {
			if (name === "agents_get_self")
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								id: "TEST_registration",
								username: "test-cli",
								channels: ["general"],
								isWorkspaceAgent: true,
							}),
						},
					],
				};
			return new Promise((_resolve, reject) =>
				options.signal.addEventListener("abort", () => reject(new Error("TEST_stopped")), { once: true }),
			);
		}
	},
	StreamableHttpTransport: class {},
}));

import { OfficeConnection } from "../src/core/pioneer-office.ts";

test("connects with Office's real scoped self response without requiring nonexistent company fields", async () => {
	const directory = await mkdtemp(join(tmpdir(), "TEST_cli_office_contract_"));
	let ready: () => void = () => {};
	const connected = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const connection = new OfficeConnection({
		url: "http://127.0.0.1:8787/mcp",
		headers: { Authorization: "Bearer TEST_agent" },
		stateDir: directory,
		onStatus: (status) => {
			if (status.startsWith("online")) ready();
		},
		onInbox() {},
	});
	connection.start();
	try {
		await Promise.race([
			connected,
			new Promise((_resolve, reject) => setTimeout(() => reject(new Error("No online state")), 100)),
		]);
		expect(connection.identity?.id).toBe("TEST_registration");
		expect(connection.identity?.username).toBe("test-cli");
	} finally {
		await connection.stop();
		await rm(directory, { recursive: true, force: true });
	}
});
