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

export interface TodoTask {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned";
}

/** The host's provider-executed-tool bridge, as far as Antigravity's results use it. */
export interface LiveBridge {
	/** End a call's card with its result. */
	settle(result: ToolResultMessage): void;
	/**
	 * Antigravity's plan updates this OMP session's todo list (the HUD and `todo` state follow, and
	 * reloads keep it), the way OMP's Cursor provider mirrors Cursor's server-owned todos; the card
	 * ends with it. `listFor` turns the plan into the whole list to commit (todos.ts).
	 */
	todos(plan: TodoTask[], result: ToolResultMessage): void;
}

export function liveBridge(options: unknown, listFor: (plan: TodoTask[]) => TodoTask[] = plan => plan): LiveBridge | undefined {
	if (!isRecord(options)) return undefined;
	const loaded = options.cursorExecHandlers;
	const load = options.loadCursorExecHandlers;
	if (loaded === undefined && typeof load !== "function") return undefined;
	let bridge: Promise<unknown> | undefined;
	const withHandlers = (use: (handlers: Record<string, unknown>) => void) => {
		bridge ??= loaded !== undefined ? Promise.resolve(loaded) : Promise.resolve().then(() => (typeof load === "function" ? load() : undefined));
		void bridge
			.then(handlers => {
				if (isRecord(handlers)) use(handlers);
			})
			.catch(() => {
				// Cosmetic: the result still reaches the transcript through `cursorOnToolResult`.
			});
	};
	return {
		settle: result =>
			withHandlers(handlers => {
				if (typeof handlers.editSettled === "function") handlers.editSettled(result);
			}),
		todos: (plan, result) =>
			withHandlers(handlers => {
				if (typeof handlers.todoSync === "function") handlers.todoSync({ todos: listFor(plan), merged: false }, result.toolCallId, null, "update");
				else if (typeof handlers.editSettled === "function") handlers.editSettled(result);
			}),
	};
}
