import type { ExtensionFactory } from "../extensions/types.ts";
import { checkToolCall } from "./containment.ts";

/** First containment layer: every tool call is checked before any IO; the Seatbelt layer backs it up. */
export function containmentExtension(dir: string): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (event, ctx) => {
			const reason = checkToolCall(event.toolName, event.input as Record<string, unknown>, dir, ctx.cwd);
			return reason ? { block: true, reason } : undefined;
		});
	};
}
