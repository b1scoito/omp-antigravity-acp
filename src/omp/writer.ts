/**
 * Builds one OMP assistant message from an Antigravity turn, the way OMP's own providers do: text
 * and thinking deltas in arrival order, Antigravity's tool calls as native tool-call blocks (marked
 * as already executed, with their results handed to OMP), usage, then exactly one terminal `done` or
 * `error` event. Nothing is written into the transcript that the model did not produce.
 */

import type { Api, AssistantMessage, AssistantMessageEvent, Model, ToolCall, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { Flag } from "@oh-my-pi/pi-ai/error";
import { calculateUsageCost } from "@oh-my-pi/pi-catalog/models";
import type { AgyError } from "../acp/errors.ts";
import type { PromptUsage } from "../acp/types.ts";
import type { ToolRendering } from "../config/schema.ts";
import type { AgyPayload } from "../sessions/manager.ts";
import type { ActiveTurn, ToolEvent, TurnSink } from "../sessions/turn.ts";
import type { BackgroundWait } from "./background.ts";
import type { CommandFrame, LiveBridge } from "./live-settle.ts";
import { type AskQuestion, askQuestionsOf, continuingToolResult, stepsOf, toOmpToolCall, toOmpToolResult, unfinishedToolResult } from "./tools.ts";
import { isRecord } from "../util/guards.ts";

/** The part of AssistantMessageEventStream this writer uses (keeps tests free of the host bundle). */
export interface EventSink {
	push(event: AssistantMessageEvent): void;
}

export interface WriterOptions {
	toolRendering: ToolRendering;
	/**
	 * OMP's marker for tool calls a provider already executed (`kCursorExecResolved`); OMP's agent
	 * loop never runs a call carrying it. Without it tool calls are not shown at all, since an
	 * unmarked call would be executed by OMP a second time.
	 */
	executedMarker: symbol | undefined;
	/** Where results of executed calls go (`SimpleStreamOptions.cursorOnToolResult`, or an agent transcript). */
	onToolResult: ((result: ToolResultMessage) => unknown) | undefined;
	/** The host's bridge for provider-executed calls: live card results, Antigravity's plan as OMP's todo list. */
	live?: LiveBridge | undefined;
	/** Transient progress text for the host spinner. */
	onStatus(text: string | undefined): void;
}

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

/** Silence after Antigravity's text before its block ends (see `#endPausedText`). */
const TEXT_SETTLE_MS = 3_000;

export class MessageWriter implements TurnSink {
	readonly output: AssistantMessage;
	readonly #stream: EventSink;
	readonly #options: WriterOptions;
	#open: { kind: "text" | "thinking"; index: number; messageId: string | undefined } | undefined;
	/** Shown tool calls still waiting for their result. */
	readonly #pendingTools = new Map<string, ToolCall>();
	/** Every call shown in this message; each is shown and answered once. */
	readonly #shownTools = new Set<string>();
	/** Open Antigravity questions (`ask` calls) by call id. */
	readonly #asks = new Map<string, AskQuestion[]>();
	/**
	 * Text after a question, held back: Antigravity repeats an `ask_question` as text because it
	 * cannot ask over ACP. Dropped when OMP asks the question natively, shown otherwise.
	 */
	#heldText: string[] = [];
	#textTimer: Timer | undefined;
	#finished = false;
	/** Resolves once this message shows something (text or a tool call). */
	readonly #shown = Promise.withResolvers<void>();
	#hasOutput = false;
	/** The model's list prices, which usage is priced at (OMP shows plan usage at list prices). */
	readonly #cost: Model<Api>["cost"] | undefined;

	constructor(model: Pick<Model<Api>, "id" | "provider" | "api"> & Partial<Pick<Model<Api>, "cost">>, stream: EventSink, options: WriterOptions) {
		this.#stream = stream;
		this.#options = options;
		this.#cost = model.cost;
		this.output = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: this.output });
	}

	get finished(): boolean {
		return this.#finished;
	}

	/** This message shows text or a tool call: OMP fails a reply that ends without either. */
	get hasOutput(): boolean {
		return this.#hasOutput;
	}

	/** Resolves once {@link hasOutput}. */
	get shown(): Promise<void> {
		return this.#shown.promise;
	}

	#markOutput(): void {
		if (this.#hasOutput) return;
		this.#hasOutput = true;
		this.#shown.resolve();
	}

	text(delta: string, messageId: string | undefined): void {
		if (this.#asks.size > 0 && !this.#finished) {
			this.#heldText.push(delta);
			return;
		}
		this.#append("text", delta, messageId);
	}

	/** Questions Antigravity asked in this turn that have no answer yet. */
	get openQuestions(): Array<{ id: string; questions: AskQuestion[] }> {
		return [...this.#asks].map(([id, questions]) => ({ id, questions }));
	}

	/** Answer the open questions (undefined: not answered here) and release or drop the held text. */
	answerQuestions(answer: (id: string) => ToolResultMessage): void {
		const answered = this.#asks.size > 0;
		for (const id of this.#asks.keys()) {
			this.#pendingTools.delete(id);
			this.#deliver(answer(id));
		}
		this.#asks.clear();
		if (answered) this.#heldText = [];
	}

	#releaseHeldText(): void {
		const held = this.#heldText.join("");
		this.#heldText = [];
		if (held) this.#append("text", held, undefined);
	}

	thinking(delta: string, messageId: string | undefined): void {
		this.#append("thinking", delta, messageId);
	}

	status(text: string | undefined): void {
		this.#options.onStatus(text);
	}

	tool(event: ToolEvent): void {
		const { executedMarker, onToolResult, toolRendering } = this.#options;
		if (this.#finished || toolRendering === "hidden" || !executedMarker || !onToolResult) return;
		if (event.phase === "start") {
			// Antigravity re-reports a call in a later turn (e.g. its question after the answer).
			if (this.#shownTools.has(event.id)) return;
			this.#shownTools.add(event.id);
			this.#close();
			const mapped = toOmpToolCall(event);
			const call: ToolCall = { type: "toolCall", id: event.id, name: mapped.name, arguments: mapped.arguments };
			const summary = isRecord(event.rawInput) ? event.rawInput.toolSummary : undefined;
			if (typeof summary === "string" && summary.trim()) {
				call.intent = summary;
				call.arguments = { i: summary, ...mapped.arguments };
			}
			(call as ToolCall & Record<symbol, true>)[executedMarker] = true;
			this.#pendingTools.set(event.id, call);
			const questions = askQuestionsOf(event);
			if (questions) this.#asks.set(event.id, questions);
			this.#emitCall(call);
			this.#options.live?.start?.(call);
			this.#markOutput();
			return;
		}
		// A call from an earlier reply of the same turn (it ran in the background): shown here when it ends.
		if (!this.#shownTools.has(event.id)) {
			const id = `${event.id}:end`;
			if (this.#shownTools.has(id)) return;
			this.tool({ ...event, id, phase: "start" });
			this.tool({ ...event, id });
			return;
		}
		const toolName = this.#pendingTools.get(event.id)?.name;
		if (toolName === undefined) return;
		this.#pendingTools.delete(event.id);
		this.#asks.delete(event.id);
		const result = toOmpToolResult(event, toolName);
		const steps = stepsOf(event);
		// A plan Antigravity rejected (e.g. over its 12-step limit) never touches the session's list.
		if (steps && this.#options.live && event.status === "completed") {
			onToolResult(this.#options.live.todos(steps, result));
			return;
		}
		this.#deliver(result);
	}

	#deliver(result: ToolResultMessage): void {
		this.#options.onToolResult?.(result);
		this.#options.live?.settle(result);
	}

	#append(kind: "text" | "thinking", delta: string, messageId: string | undefined): void {
		if (!delta || this.#finished) return;
		const open = this.#open;
		// A new Antigravity message (messageId change) inside the same kind continues the block with a
		// paragraph break, so separate steps do not run together.
		if (open && open.kind === kind) {
			if (messageId !== open.messageId) delta = `\n\n${delta.replace(/^\n+/, "")}`;
			open.messageId = messageId;
			this.#delta(open.index, kind, delta);
			return;
		}
		this.#close();
		if (kind === "text") this.output.content.push({ type: "text", text: "" });
		else this.output.content.push({ type: "thinking", thinking: "" });
		const index = this.output.content.length - 1;
		this.#open = { kind, index, messageId };
		this.#stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.output });
		this.#delta(index, kind, delta.replace(/^\n+/, ""));
	}

	#delta(index: number, kind: "text" | "thinking", delta: string): void {
		const block = this.output.content[index];
		if (kind === "text" && block?.type === "text") {
			block.text += delta;
			if (delta.trim()) this.#markOutput();
			clearTimeout(this.#textTimer);
			this.#textTimer = setTimeout(() => this.#endPausedText(), TEXT_SETTLE_MS);
			this.#textTimer.unref?.();
		} else if (kind === "thinking" && block?.type === "thinking") block.thinking += delta;
		else return;
		this.#stream.push({ type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: index, delta, partial: this.output });
	}

	/**
	 * With secrets configured, OMP shows a streaming text block only up to the prefix no later text
	 * can turn into a secret (its last word waits) until the block ends, and it sees a text block
	 * end only when another block's delta follows. Antigravity goes quiet after a message while its
	 * background work runs, so a paused text block ends with an empty thinking block (never shown);
	 * later text starts a new block.
	 */
	#endPausedText(): void {
		if (this.#finished || this.#open?.kind !== "text") return;
		this.#close();
		this.output.content.push({ type: "thinking", thinking: "" });
		const index = this.output.content.length - 1;
		this.#stream.push({ type: "thinking_start", contentIndex: index, partial: this.output });
		this.#stream.push({ type: "thinking_delta", contentIndex: index, delta: "", partial: this.output });
		this.#stream.push({ type: "thinking_end", contentIndex: index, content: "", partial: this.output });
	}

	#close(): void {
		clearTimeout(this.#textTimer);
		const open = this.#open;
		if (!open) return;
		this.#open = undefined;
		const block = this.output.content[open.index];
		if (block?.type === "text") {
			this.#stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: this.output });
		} else if (block?.type === "thinking") this.#stream.push({ type: "thinking_end", contentIndex: open.index, content: block.thinking, partial: this.output });
	}

	get hasPendingCommands(): boolean {
		for (const call of this.#pendingTools.values()) if (call.name === "bash") return true;
		return false;
	}

	/** The first reply owns the call. OMP journals the final frame as job_result, not a new bash call. */
	parkCommands(turn: ActiveTurn, jobs: BackgroundWait, send: CommandFrame): void {
		for (const [id, call] of this.#pendingTools) {
			if (call.name !== "bash") continue;
			const jobId = jobs.trackCommand(id, call.intent ?? String(call.arguments.command));
			if (!jobId) continue;
			const job = { jobId, type: "bash" };
			const start: ToolResultMessage = {
				role: "toolResult", toolCallId: id, toolName: "bash", isError: false, timestamp: Date.now(),
				content: [{ type: "text", text: `Background job ${jobId}` }],
				details: { async: { ...job, state: "running" } },
			};
			this.#pendingTools.delete(id);
			this.#options.onToolResult?.(start);
			send(start, call.arguments, true);
			turn.routeToolEnd(id, (event, cancelled) => {
				const result = event ? toOmpToolResult(event, "bash") : unfinishedToolResult(id, "bash");
				const details = isRecord(result.details) ? result.details : {};
				const state = cancelled || details.exitCode === -1 ? "cancelled" : result.isError ? "failed" : "completed";
				result.details = { ...details, async: { ...job, state } };
				send(result, call.arguments, false);
			});
		}
	}

	/**
	 * Every shown call gets exactly one result, or OMP drops the pair when it rebuilds the session.
	 * `continues`: the turn goes on in the next reply, so calls still running say so instead of failing.
	 */
	#settleTools(continues?: string): void {
		this.#releaseHeldText();
		this.#close();
		for (const [id, call] of this.#pendingTools) this.#deliver(continues ? continuingToolResult(id, call.name, continues) : unfinishedToolResult(id, call.name));
		this.#pendingTools.clear();
		this.#asks.clear();
	}

	/** Adds one Antigravity turn's usage (a reply can span several turns, e.g. after a question). */
	addUsage(turn: PromptUsage | undefined, context: { used: number; size: number } | undefined): void {
		const usage = this.output.usage;
		if (turn) {
			usage.input += turn.inputTokens ?? 0;
			usage.output += turn.outputTokens ?? 0;
			usage.cacheRead += turn.cachedReadTokens ?? 0;
			usage.cacheWrite += turn.cachedWriteTokens ?? 0;
			if (turn.thoughtTokens !== undefined) usage.reasoningTokens = (usage.reasoningTokens ?? 0) + turn.thoughtTokens;
		}
		if (context) usage.contextTokens = context.used;
		usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		if (this.#cost) calculateUsageCost(this.#cost, usage, this.output.timestamp);
	}

	#emitCall(call: ToolCall): void {
		const contentIndex = this.output.content.push(call) - 1;
		this.#stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
		this.#stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: this.output });
		this.#stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
	}

	/** Only outstanding local MCP requests are runnable. ACP's own calls stay marked resolved. */
	requestTools(requests: readonly { call: ToolCall }[], payload: AgyPayload, continues: string): void {
		this.#settleTools(continues);
		for (const { call } of requests) this.#emitCall(call);
		this.#finished = true;
		this.output.stopReason = "toolUse";
		this.output.providerPayload = payload as unknown as AssistantMessage["providerPayload"];
		this.#stream.push({ type: "done", reason: "toolUse", message: this.output });
	}

	/** `continues`: the Antigravity turn goes on in the next reply (calls still running say this). */
	finish(payload: AgyPayload | undefined, continues?: string): void {
		if (this.#finished) return;
		this.#settleTools(continues);
		this.#close();
		this.#finished = true;
		this.output.stopReason = "stop";
		// ProviderPayload is a closed union in pi-ai; consumers ignore payload types they do not own.
		if (payload) this.output.providerPayload = payload as unknown as AssistantMessage["providerPayload"];
		this.#stream.push({ type: "done", reason: "stop", message: this.output });
	}

	/** Fail like any OMP provider: OMP shows the error; partial output and executed tools stay. */
	fail(error: AgyError, payload: AgyPayload | undefined, aborted: boolean): void {
		if (this.#finished) return;
		this.#settleTools();
		this.#close();
		this.#finished = true;
		this.output.stopReason = aborted ? "aborted" : "error";
		this.output.errorMessage = error.message;
		// Antigravity already retried these itself (up to ~7 minutes): OMP must not replay them on the
		// same model (it may still walk a fallback chain the user configured).
		if (error.kind === "rate-limited" || error.kind === "inactivity-timeout") this.output.errorId = Flag.RetriesExhausted;
		if (payload) this.output.providerPayload = payload as unknown as AssistantMessage["providerPayload"];
		this.#stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: this.output });
	}
}
