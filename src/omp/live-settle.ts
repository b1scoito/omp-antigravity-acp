/**
 * Live results on Antigravity's tool cards.
 *
 * OMP fills a tool card's result (and stops its spinner) from tool-execution events, which a provider
 * cannot emit. The host does hand providers that execute tools themselves a bridge for exactly this —
 * `loadCursorExecHandlers` in the stream options, used by OMP's Cursor provider — whose
 * `editSettled(result)` ends a provider-executed call's card with its result. When the host offers
 * it, every Antigravity result settles its card the moment Antigravity reports it; otherwise results
 * appear when the transcript is reloaded.
 */

import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "../util/guards.ts";

export function liveToolSettler(options: unknown): ((result: ToolResultMessage) => void) | undefined {
	if (!isRecord(options)) return undefined;
	const loaded = options.cursorExecHandlers;
	const load = options.loadCursorExecHandlers;
	if (loaded === undefined && typeof load !== "function") return undefined;
	let bridge: Promise<unknown> | undefined;
	return result => {
		bridge ??= loaded !== undefined ? Promise.resolve(loaded) : Promise.resolve().then(() => (typeof load === "function" ? load() : undefined));
		void bridge
			.then(handlers => {
				if (isRecord(handlers) && typeof handlers.editSettled === "function") handlers.editSettled(result);
			})
			.catch(() => {
				// Cosmetic: the result still reaches the transcript through `cursorOnToolResult`.
			});
	};
}
