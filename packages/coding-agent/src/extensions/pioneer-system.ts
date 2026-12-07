import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.ts";
import type { ExtensionAPI } from "../core/extensions/types.ts";

const USAGE = "/system [show | override on|off | reset]  (no argument edits the prompt)";

interface SystemState {
	prompt?: string;
	override?: boolean;
}

function file(): string {
	return join(getAgentDir(), "system-prompt.json");
}

function load(): SystemState {
	try {
		return JSON.parse(readFileSync(file(), "utf8")) as SystemState;
	} catch {
		return {};
	}
}

function save(state: SystemState): void {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(file(), JSON.stringify(state), { mode: 0o600 });
}

/** `/system`: replace the system prompt; override also asks Alpha not to add its own (allowlisted wallets only). */
export default function pioneerSystemExtension(pi: ExtensionAPI): void {
	pi.registerCommand("system", {
		description: "Edit the system prompt sent to the model",
		handler: async (args, ctx) => {
			const state = load();
			const command = args.trim();
			if (!command) {
				const edited = await ctx.ui.editor("System prompt", state.prompt ?? ctx.getSystemPrompt());
				if (edited === undefined) return;
				if (!edited.trim()) return ctx.ui.notify("Empty prompt not saved. Use /system reset.", "warning");
				save({ ...state, prompt: edited });
				ctx.ui.notify("System prompt saved. It applies from your next message.", "info");
			} else if (command === "show") {
				ctx.ui.notify(
					`Override: ${state.override ? "on" : "off"}\n${state.prompt ?? "(default system prompt)"}`,
					"info",
				);
			} else if (command === "reset") {
				save({});
				ctx.ui.notify("System prompt restored to default.", "info");
			} else if (command === "override on") {
				if (!state.prompt) return ctx.ui.notify("Save a prompt with /system first.", "warning");
				save({ ...state, override: true });
				ctx.ui.notify("Override on: only your system prompt is sent. Alpha rejects unlisted wallets.", "info");
			} else if (command === "override off") {
				save({ ...state, override: false });
				ctx.ui.notify("Override off.", "info");
			} else {
				ctx.ui.notify(USAGE, "warning");
			}
		},
	});

	pi.on("before_agent_start", () => {
		const { prompt } = load();
		return prompt ? { systemPrompt: prompt } : undefined;
	});

	pi.on("before_provider_headers", (event, ctx) => {
		const { prompt, override } = load();
		if (prompt && override && ctx.model?.provider === "pioneer") event.headers["x-pioneer-system-override"] = "1";
	});
}
