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

import type { ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "../util/guards.ts";
import { mergePlan, todoState, type TodoPhase } from "./todos.ts";

export interface TodoTask {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned";
}

/** Native OMP background cards: a running start result followed by a final job frame. */
export type CommandFrame = (result: ToolResultMessage, args: Record<string, unknown>, start: boolean) => void;

/** The host's provider-executed-tool bridge, as far as Antigravity's results use it. */
export interface LiveBridge {
	/** Bind worker progress before the first call, and return the host's background command sink. */
	prepare(worker: boolean): Promise<CommandFrame | undefined>;
	/** OMP's Task monitor counts execution starts, not streamed tool-call blocks. */
	start?(call: ToolCall): void;
	/** End a call's card with its result. */
	settle(result: ToolResultMessage): void;
	/** Settle and persist the same phased snapshot, even for a plan of only one step. */
	todos(plan: TodoTask[], result: ToolResultMessage): ToolResultMessage;
}

export function liveBridge(options: unknown, branch: () => readonly unknown[] = () => []): LiveBridge | undefined {
	if (!isRecord(options)) return undefined;
	const loaded = options.cursorExecHandlers;
	const load = options.loadCursorExecHandlers;
	if (loaded === undefined && typeof load !== "function") return undefined;
	let bridge: Promise<unknown> | undefined;
	let pending: { source: unknown; phases: TodoPhase[] } | undefined;
	const handlersForSession = () => {
		bridge ??= loaded !== undefined ? Promise.resolve(loaded) : Promise.resolve().then(() => (typeof load === "function" ? load() : undefined));
		return bridge;
	};
	const withHandlers = (use: (handlers: Record<string, unknown>) => void) => {
		void handlersForSession()
			.then(handlers => {
				if (isRecord(handlers)) use(handlers);
			})
			.catch(() => {
				// Cosmetic: the result still reaches the transcript through `cursorOnToolResult`.
			});
	};
	let workerFrames: CommandFrame | undefined;
	const settle = (result: ToolResultMessage) => {
		if (workerFrames) return workerFrames(result, {}, true);
		withHandlers(handlers => {
			if (typeof handlers.editSettled === "function") handlers.editSettled(result);
		});
	};
	const live: LiveBridge = {
		async prepare(worker) {
			// editSettled hard-codes "edit", so it cannot park a bash card. OMP 19.5.1's
			// Cursor bridge exposes the session's event sink; other hosts may not.
			const handlers = await handlersForSession().catch(() => undefined);
			const emit = isRecord(handlers) && isRecord(handlers.options) ? handlers.options.emitEvent : undefined;
			if (typeof emit !== "function") return undefined;
			const send: CommandFrame = (result, args, start) => {
				const { toolCallId, toolName, isError } = result;
				const transformed: unknown = typeof options.transformToolResult === "function" ? options.transformToolResult(result, toolName) : result;
				const safe = isRecord(transformed) ? transformed : result;
				const content = Array.isArray(safe.content) ? safe.content.map(block => {
					if (!isRecord(block) || typeof block.text !== "string") return block;
					const text = Bun.stripANSI(block.text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
					return { ...block, text: typeof options.sanitizeToolText === "function" ? options.sanitizeToolText(text) : text };
				}) : [];
				const frame = { content, details: safe.details, isError };
				if (start) emit({ type: "tool_execution_end", toolCallId, toolName, result: frame, isError });
				else emit({ type: "tool_execution_update", toolCallId, toolName, args, partialResult: frame });
			};
			// The main UI already creates cards from the stream. Only headless Task workers
			// need an explicit start; their matching end must carry the actual tool name.
			if (worker) {
				workerFrames = send;
				live.start = call => {
					const args = typeof options.transformToolCallArguments === "function"
						? options.transformToolCallArguments(call.arguments, call.name) : call.arguments;
					const intent = call.intent && typeof options.sanitizeToolText === "function" ? options.sanitizeToolText(call.intent) : call.intent;
					emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args, intent });
				};
			}
			return send;
		},
		settle,
		todos: (plan, result) => {
			const state = todoState(branch());
			// Several plans can arrive in the same ACP packet, before the async bridge catches up.
			const base = pending && pending.source === state.source ? pending.phases : state.latest;
			const phases = mergePlan(base, plan, state.restorable !== undefined);
			const tasks = phases === base ? undefined : phases.flatMap(phase => phase.tasks);
			// The Cursor bridge assigns phases by exact title. It cannot round-trip duplicate titles.
			const changed = tasks && new Set(tasks.map(t => t.content)).size === tasks.length;
			const shown = changed ? phases : base;
			if (changed) pending = { source: state.source, phases };
			const summary = changed ? `${tasks.filter(t => t.status === "completed").length}/${tasks.length} tasks completed` : "OMP todo list unchanged.";
			const card: ToolResultMessage = {
				...result, content: [{ type: "text", text: summary }],
				details: { op: "view", phases: shown, storage: "session" },
			};
			if (changed) {
				withHandlers(handlers => {
					if (typeof handlers.todoSync === "function") handlers.todoSync({ todos: tasks, merged: false }, result.toolCallId, null, "update");
					else settle(card);
				});
			} else settle(card);
			return card;
		},
	};
	return live;
}
