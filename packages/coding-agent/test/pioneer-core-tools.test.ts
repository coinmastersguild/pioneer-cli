import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { PioneerCoreClient } from "../src/core/pioneer-core.ts";

// SPEC-052: synthetic tokens only; no provider or native owner credentials.
const directories: string[] = [];
afterEach(async () => {
	for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
async function fixture(request: typeof fetch) {
	const directory = await mkdtemp(join(tmpdir(), "TEST_cli_core_tools_"));
	directories.push(directory);
	const discoveryPath = join(directory, "discovery.json"),
		tokenPath = join(directory, "agent-token");
	await writeFile(discoveryPath, JSON.stringify({ url: "http://127.0.0.1:19713" }));
	await writeFile(tokenPath, "TEST_SCOPED_AGENT_TOKEN", { mode: 0o600 });
	return new PioneerCoreClient({ discoveryPath, tokenPath, fetch: request });
}
const input = {
	credential: "TEST_PROVIDER_KEY",
	purpose: "Synthetic discovery only",
	method: "GET" as const,
	url: "https://provider.example/v1/models",
};
test("distinguishes disabled API execution from a missing grant using safe Core status", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ error: "TEST_PRIVATE_DETAIL" }, { status: 403 }))
		.mockResolvedValueOnce(Response.json({ offline: true, security: { unlocked: true } }));
	const client = await fixture(request);
	await expect(client.execute(input)).rejects.toThrow("Core: approved API requests are disabled");
	expect(request.mock.calls.map((call) => call[0])).toEqual([
		"http://127.0.0.1:19713/v1/tools/execute",
		"http://127.0.0.1:19713/v1/status",
	]);
});
test("broker request goes only to local Core with a handle and returns provider data", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			decision: "allow",
			requestId: "TEST_receipt",
			policyDigest: "TEST_policy",
			result: { status: 200, body: '{"data":[]}' },
		}),
	);
	const client = await fixture(request);
	await expect(client.execute(input)).resolves.toEqual({
		requestId: "TEST_receipt",
		status: 200,
		body: '{"data":[]}',
	});
	expect(request).toHaveBeenCalledWith(
		"http://127.0.0.1:19713/v1/tools/execute",
		expect.objectContaining({
			redirect: "error",
			body: JSON.stringify(input),
			headers: { Authorization: "Bearer TEST_SCOPED_AGENT_TOKEN", "Content-Type": "application/json" },
		}),
	);
	expect(request).toHaveBeenCalledTimes(1);
});
test("JSON request bodies get a content type without accepting caller authentication headers", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValue(Response.json({ decision: "allow", requestId: "TEST", result: { status: 200, body: "{}" } }));
	await (await fixture(request)).execute({ ...input, method: "POST", body: "{}" });
	expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
		headers: { "content-type": "application/json" },
	});
});
test("denial and malformed responses never become successful provider results", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({
				decision: "deny",
				reason: "TEST_PRIVATE_SERVER_DETAIL",
				result: { status: 200, body: "not authorized" },
			}),
		)
		.mockResolvedValueOnce(Response.json({ decision: "allow", requestId: "TEST", result: { status: 200 } }))
		.mockResolvedValueOnce(
			Response.json({ decision: "allow", requestId: "TEST", result: { status: 999, body: "invalid" } }),
		);
	const client = await fixture(request);
	await expect(client.execute(input)).rejects.toThrow("Core: protected request denied");
	await expect(client.execute(input)).rejects.toThrow("Invalid Core tool response");
	await expect(client.execute(input)).rejects.toThrow("Invalid Core tool response");
	expect(request).toHaveBeenCalledTimes(3);
});
test("locked/offline calls are explicit errors and never retry directly", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ error: "TEST_PRIVATE_SERVER_DETAIL" }, { status: 423 }))
		.mockResolvedValueOnce(Response.json({ error: "TEST_PRIVATE_SERVER_DETAIL" }, { status: 403 }))
		.mockResolvedValueOnce(Response.json({ offline: false }));
	const client = await fixture(request);
	await expect(client.execute(input)).rejects.toThrow("unlock vault");
	await expect(client.execute(input)).rejects.toThrow("check access grants");
	expect(request).toHaveBeenCalledTimes(3);
});
test("rejects URL credentials, caller authentication headers and oversized bodies before Core", async () => {
	const request = vi.fn<typeof fetch>();
	const client = await fixture(request);
	for (const extra of [
		{ url: "https://user:password@provider.example/v1" },
		{ url: "http://provider.example/v1" },
		{ headers: { Authorization: "TEST_FORBIDDEN" } },
		{ body: "x".repeat(256001) },
	]) {
		await expect(client.execute({ ...input, ...extra })).rejects.toThrow("Invalid protected request");
	}
	expect(request).not.toHaveBeenCalled();
});
test("uses a broker-sized deadline and propagates cancellation without retry", async () => {
	const timeout = vi.spyOn(AbortSignal, "timeout");
	const request = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
		options?.signal?.throwIfAborted();
		throw new Error("TEST_transport_stopped");
	});
	const client = await fixture(request),
		controller = new AbortController();
	controller.abort();
	await expect(client.execute(input, controller.signal)).rejects.toThrow();
	expect(timeout).toHaveBeenCalledWith(45000);
	expect(request).toHaveBeenCalledTimes(1);
	timeout.mockRestore();
});
