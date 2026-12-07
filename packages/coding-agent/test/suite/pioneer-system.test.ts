import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentSystemPrompt, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import pioneerSystemExtension from "../../src/extensions/pioneer-system.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.unstubAllEnvs();
});

describe("/system", () => {
	it("sends exactly the edited prompt, then the default again after reset", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pioneer-system-"));
		vi.stubEnv(ENV_AGENT_DIR, dir);
		const harness = await createHarness({ extensionFactories: [pioneerSystemExtension] });
		cleanups.push(() => {
			harness.cleanup();
			rmSync(dir, { recursive: true, force: true });
		});
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ editor: async () => "ONLY THIS" }),
		});
		const seen: Array<string | undefined> = [];
		const reply = (context: TranscriptContext) => {
			seen.push(getCurrentSystemPrompt(context.messages));
			return fauxAssistantMessage("ok");
		};
		harness.setResponses([reply, reply]);

		await harness.session.prompt("/system");
		await harness.session.prompt("hi");
		await harness.session.prompt("/system reset");
		await harness.session.prompt("again");

		expect(seen[0]).toBe("ONLY THIS");
		expect(seen[1]).not.toBe("ONLY THIS");
	});
});
