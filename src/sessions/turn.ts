/**
 * One prompt turn on a live Antigravity session.
 *
 * Timing is tracked separately for: first event after the prompt, silence between events
 * (paused while a permission dialog is open), and overall duration. A quiet runtime whose process
 * is alive is reported as quiet, never as dead; process exit is detected from the process itself.
 *
 * Native steering: a `session/prompt` sent while a turn runs steers it (agy answers the superseded
 * prompt with `end_turn` immediately and the newest prompt's answer ends the whole turn — observed
 * with agy 1.5.29). Only the newest prompt's answer finishes the turn here.
 *
 * Cancellation sends `session/cancel`, aborts open permission dialogs (answered `cancelled`) and waits
 * `cancelGraceMs` for the runtime's `stopReason: "cancelled"`. A prompt that never settles leaves the
 * session `unsettled`; the next turn waits for it instead of overlapping.
 */

import { AgyError, asAgyError, RATE_LIMIT_PATTERN } from "../acp/errors.ts";
import type {
	ContentBlock,
	PromptResponse,
	PromptUsage,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionUpdate,
	ToolCallFields,
	ToolCallStatus,
} from "../acp/types.ts";
import type { Timeouts } from "../config/schema.ts";
import type { AgyRuntime } from "../runtime/process.ts";
import type { NativeMcp } from "./native-mcp.ts";

export interface ToolDiff {
	path: string;
	oldText: string | undefined;
	newText: string;
}

/** One of Antigravity's own tool calls (executed by Antigravity, displayed by the host). */
export interface ToolEvent {
	id: string;
	phase: "start" | "end";
	title: string;
	/** ACP tool kind (`execute`, `read`, `edit`, …). */
	kind?: string;
	/** agy's own tool name (`run_command`, …), when it sends one. */
	name?: string;
	status: ToolCallStatus;
	/** Tool arguments as Antigravity reported them. */
	rawInput?: unknown;
	/** Files touched, from diffs or locations. */
	paths: string[];
	/** `end`: text output. */
	output?: string;
	/** `end`: file edits. */
	diffs?: ToolDiff[];
	/** `end`: structured output as Antigravity reported it. */
	rawOutput?: unknown;
}

export interface TurnSink {
	text(delta: string, messageId: string | undefined): void;
	thinking(delta: string, messageId: string | undefined): void;
	tool(event: ToolEvent): void;
	/** Transient progress line (host spinner), never part of the transcript. */
	status(text: string | undefined): void;
}

export type PermissionAsker = (request: RequestPermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>;

/** What a running turn did, for observers that outlive the OMP message it streams into. */
export type TurnActivity =
	| { kind: "output" }
	| { kind: "tool-start"; id: string; title: string }
	| { kind: "tool-end"; id: string; title: string; status: ToolCallStatus; output: string };

export type TurnPhase = "starting" | "generating" | "tool-running" | "awaiting-permission" | "cancelling" | "finished";

export interface TurnResult {
	outcome: "completed" | "cancelled" | "failed";
	stopReason?: string;
	usage?: PromptUsage;
	error?: AgyError;
	/** The prompt may still be running in the runtime (cancel grace expired). */
	unsettled?: Promise<unknown>;
	/** Text of the final agent message (for diagnostics and rate-limit notice detection). */
	finalText: string;
	sawEvent: boolean;
	/** Antigravity started at least one tool: the turn may have changed something. */
	sawTools: boolean;
}

interface ToolState {
	title: string;
	kind?: string;
	name?: string;
	rawInput?: unknown;
	status: ToolCallStatus;
	started: boolean;
	ended: boolean;
	native?: boolean;
	paths: Set<string>;
	/** A previous reply's card still owns this result, even while the turn is between sinks. */
	onEnd?: (event: ToolEvent | undefined, cancelled: boolean) => void;
}

/** agy ≥1.5.14 ends a turn whose own retries failed with one `⚠ <error>` line. */
const FINAL_NOTICE = /^\s*⚠\uFE0F?\s*(.+?)\s*$/s;
/** Older agy builds print a retry notice per attempt into the message stream. */
const RETRY_NOTICE = /API error \(attempt (\d+)\)/;

const PROGRESS_UPDATES: Record<string, true> = {
	agent_message_chunk: true,
	agent_thought_chunk: true,
	tool_call: true,
	tool_call_update: true,
	plan: true,
};

export class ActiveTurn {
	readonly #runtime: AgyRuntime;
	readonly #sessionId: string;
	#sink: TurnSink;
	readonly #observers = new Set<(activity: TurnActivity) => void>();
	#unbindSignal: (() => void) | undefined;
	#lastMessageId: string | undefined;
	readonly #timeouts: Timeouts;
	readonly #ask: PermissionAsker;
	readonly #native?: NativeMcp;
	#phase: TurnPhase = "starting";
	#promptSeq = 0;
	readonly #startedAt = Date.now();
	#lastEventAt = 0;
	#sawEvent = false;
	#pausedSince: number | undefined;
	#pausedTotal = 0;
	#quietNoticeShown = false;
	readonly #tools = new Map<string, ToolState>();
	#finalText = "";
	#finalMessageId: string | undefined;
	#sawTools = false;
	#cancelReason: AgyError | undefined;
	readonly #permissionAbort = new AbortController();
	readonly #openPermissions = new Set<AbortController>();
	#done: PromiseWithResolvers<TurnResult> | undefined;
	#latestPrompt: Promise<PromptResponse> | undefined;
	#ticker: Timer | undefined;
	#graceTimer: Timer | undefined;
	#unsubscribeExit: (() => void) | undefined;

	constructor(runtime: AgyRuntime, sessionId: string, sink: TurnSink, timeouts: Timeouts, ask: PermissionAsker, native?: NativeMcp) {
		this.#native = native;
		this.#runtime = runtime;
		this.#sessionId = sessionId;
		this.#sink = sink;
		this.#timeouts = timeouts;
		this.#ask = ask;
	}

	get phase(): TurnPhase {
		return this.#phase;
	}
	get startedAt(): number {
		return this.#startedAt;
	}
	get lastEventAt(): number {
		return this.#lastEventAt;
	}
	/** Silence since the last update (since the prompt before the first one). */
	get quietMs(): number {
		return Date.now() - (this.#sawEvent ? this.#lastEventAt : this.#startedAt);
	}
	/** agy's newest message id in this turn (`step-N`): the turn's fork point. */
	get lastMessageId(): string | undefined {
		return this.#lastMessageId;
	}
	/** Antigravity's tool calls that started and have not ended. */
	get runningTools(): Array<{ id: string; title: string }> {
		return [...this.#tools].filter(([, tool]) => tool.started && !tool.ended).map(([id, tool]) => ({ id, title: tool.title }));
	}

	/** Where the turn's output goes from now on (the OMP message it continues in, or a buffer between messages). */
	setSink(sink: TurnSink): void {
		this.#sink = sink;
	}

	/** Divert a still-running call's one terminal event to its original card. */
	routeToolEnd(id: string, onEnd: NonNullable<ToolState["onEnd"]>): void {
		const tool = this.#tools.get(id);
		if (tool && !tool.ended) tool.onEnd = onEnd;
	}

	observe(listener: (activity: TurnActivity) => void): () => void {
		this.#observers.add(listener);
		return () => this.#observers.delete(listener);
	}

	#emit(activity: TurnActivity): void {
		for (const listener of this.#observers) listener(activity);
	}

	/** Esc of the OMP message the turn currently streams into cancels it; undefined: none. */
	bindSignal(signal: AbortSignal | undefined): void {
		this.#unbindSignal?.();
		this.#unbindSignal = undefined;
		if (!signal) return;
		const onAbort = () => void this.cancel(new AgyError("cancelled", "Cancelled by the user"));
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		this.#unbindSignal = () => signal.removeEventListener("abort", onAbort);
	}

	run(prompt: ContentBlock[], signal: AbortSignal | undefined): Promise<TurnResult> {
		if (this.#done) throw new Error("ActiveTurn.run called twice");
		const done = Promise.withResolvers<TurnResult>();
		this.#done = done;
		if (signal?.aborted) {
			this.#finish({ outcome: "cancelled", error: new AgyError("cancelled", "Cancelled before the prompt was sent"), finalText: "", sawEvent: false });
			return done.promise;
		}
		this.bindSignal(signal);
		this.#unsubscribeExit = this.#runtime.onExit(error => {
			this.#finish({ outcome: "failed", error, finalText: this.#finalText, sawEvent: this.#sawEvent });
		});
		this.#ticker = setInterval(() => this.#tick(), 1_000);
		this.#ticker.unref?.();
		this.#phase = "generating";
		this.#send(prompt);
		return done.promise.finally(() => this.bindSignal(undefined));
	}

	/** Send another prompt into the running turn (Antigravity's native steering). */
	steer(prompt: ContentBlock[]): void {
		if (!this.#done || this.#phase === "finished" || this.#phase === "cancelling") {
			throw new AgyError("busy", "No running Antigravity turn to steer");
		}
		this.#send(prompt);
	}

	#send(prompt: ContentBlock[]): void {
		const seq = ++this.#promptSeq;
		const pending = this.#runtime.prompt(this.#sessionId, prompt);
		this.#latestPrompt = pending;
		pending.then(
			response => {
				if (seq === this.#promptSeq) this.#onPromptResponse(response);
			},
			(error: unknown) => {
				if (seq === this.#promptSeq) {
					this.#finish({ outcome: "failed", error: asAgyError(error, "rpc"), finalText: this.#finalText, sawEvent: this.#sawEvent });
				}
			},
		);
	}

	#onPromptResponse(response: PromptResponse): void {
		const base = { stopReason: response.stopReason, finalText: this.#finalText, sawEvent: this.#sawEvent, ...(response.usage ? { usage: response.usage } : {}) };
		if (this.#cancelReason) {
			this.#finish({ ...base, outcome: "cancelled" });
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#finish({ ...base, outcome: "cancelled", error: new AgyError("cancelled", "Antigravity cancelled the turn") });
			return;
		}
		const notice = FINAL_NOTICE.exec(this.#finalText);
		if (notice?.[1] && RATE_LIMIT_PATTERN.test(notice[1])) {
			this.#finish({
				...base,
				outcome: "failed",
				error: new AgyError("rate-limited", `Antigravity reported an upstream limit after its own retries: ${notice[1]}`),
			});
			return;
		}
		if (response.stopReason === "refusal") {
			this.#finish({ ...base, outcome: "failed", error: new AgyError("rpc", "Antigravity ended the turn with stopReason \"refusal\"") });
			return;
		}
		this.#finish({ ...base, outcome: "completed" });
	}

	/**
	 * What Antigravity is waiting on while it sends nothing: its tool calls still running (background
	 * commands, CI watchers, builds), or background work it launched in this turn (subagents,
	 * workflows, timers). Undefined when it is waiting on nothing visible.
	 */
	waitingOn(): string | undefined {
		const running = [...this.#tools.values()].filter(tool => tool.started && !tool.ended);
		if (running.length === 1 && running[0]) {
			const tool = running[0];
			return tool.native ? `Waiting on OMP: ${tool.title}` : `Waiting on ${tool.title} (Antigravity)`;
		}
		if (running.length > 1) {
			const native = running.filter(tool => tool.native).length;
			if (!native) return `Waiting on ${running.length} Antigravity jobs`;
			if (native === running.length) return `Waiting on ${native} OMP tools`;
			return `Waiting on OMP (${native}) and Antigravity (${running.length - native})`;
		}
		const launched = [...this.#tools.values()].some(tool => tool.ended && tool.name !== undefined && BACKGROUND_LAUNCHERS[tool.name] === true);
		return launched ? "Waiting on Antigravity background work" : undefined;
	}

	#finish(result: Omit<TurnResult, "sawTools">): void {
		const done = this.#done;
		if (!done || this.#phase === "finished") return;
		// The process can exit or reject its outstanding prompt before acknowledging
		// session/cancel. Neither should advance an interrupted conversation's head.
		if (this.#cancelReason) {
			result.outcome = this.#cancelReason.kind === "cancelled" ? "cancelled" : "failed";
			result.error = this.#cancelReason;
		}
		this.#phase = "finished";
		this.#native?.endTurn();
		clearInterval(this.#ticker);
		clearTimeout(this.#graceTimer);
		this.#unsubscribeExit?.();
		this.#permissionAbort.abort();
		for (const tool of this.#tools.values()) {
			if (!tool.onEnd) continue;
			tool.onEnd(undefined, result.outcome === "cancelled");
			delete tool.onEnd;
		}
		this.#sink.status(undefined);
		done.resolve({ ...result, sawTools: this.#sawTools });
	}

	/** Cancel with `reason`; resolves once the turn finished or the grace period expired. */
	async cancel(reason: AgyError): Promise<void> {
		if (!this.#done || this.#phase === "finished" || this.#cancelReason) return;
		this.#cancelReason = reason;
		this.#phase = "cancelling";
		this.#native?.endTurn();
		this.#sink.status("Antigravity: cancelling…");
		// Spec: the client answers every pending permission request with `cancelled`.
		this.#permissionAbort.abort();
		try {
			await this.#runtime.cancel(this.#sessionId);
		} catch {
			// A closed runtime finishes the turn through onExit.
		}
		// The prompt may have answered while the notification was being written.
		if (this.phase === "finished") return;
		const latest = this.#latestPrompt;
		this.#graceTimer = setTimeout(() => {
			this.#finish({
				outcome: "cancelled",
				finalText: this.#finalText,
				sawEvent: this.#sawEvent,
				...(latest ? { unsettled: latest.catch(() => undefined) } : {}),
			});
		}, this.#timeouts.cancelGraceMs);
		this.#graceTimer.unref?.();
	}

	handleUpdate(update: SessionUpdate): void {
		if (this.phase === "finished") return;
		// Any update proves the runtime is working; only output counts as the turn's first event
		// (agy sends usage/title bookkeeping immediately after every prompt).
		this.#lastEventAt = Date.now();
		if (PROGRESS_UPDATES[update.sessionUpdate]) this.#sawEvent = true;
		else if (!this.#sawEvent) return;
		if (this.#quietNoticeShown) {
			this.#quietNoticeShown = false;
			this.#sink.status(undefined);
		}
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				if (update.content.type !== "text") return;
				const messageId = update.messageId ?? undefined;
				if (messageId) this.#lastMessageId = messageId;
				if (messageId !== this.#finalMessageId) {
					this.#finalMessageId = messageId;
					this.#finalText = "";
				}
				this.#finalText += update.content.text;
				const retry = RETRY_NOTICE.exec(update.content.text);
				if (retry) this.#sink.status(`Antigravity is retrying an upstream error (attempt ${retry[1]})`);
				if (this.#phase === "tool-running") this.#phase = "generating";
				this.#sink.text(update.content.text, messageId);
				this.#emit({ kind: "output" });
				return;
			}
			case "agent_thought_chunk":
				if (update.content.type !== "text") return;
				if (update.messageId) this.#lastMessageId = update.messageId;
				this.#sink.thinking(update.content.text, update.messageId ?? undefined);
				this.#emit({ kind: "output" });
				return;
			case "tool_call":
			case "tool_call_update":
				this.#onTool(update);
				return;
			default:
				return;
		}
	}

	#onTool(update: ToolCallFields): void {
		let state = this.#tools.get(update.toolCallId);
		if (!state) {
			state = { title: update.title || update.kind || "tool", status: "pending", started: false, ended: false, paths: new Set() };
			if (update.kind) state.kind = update.kind;
			this.#tools.set(update.toolCallId, state);
		}
		if (update.title) state.title = update.title;
		if (update.kind) state.kind = update.kind;
		if (update.name) state.name = update.name;
		if (update.rawInput !== undefined) state.rawInput = update.rawInput;
		if (update.status) state.status = update.status;
		for (const location of update.locations ?? []) state.paths.add(location.path);
		for (const content of update.content ?? []) if (content.type === "diff") state.paths.add(content.path);

		const base = {
			id: update.toolCallId,
			title: state.title,
			paths: [...state.paths],
			...(state.kind ? { kind: state.kind } : {}),
			...(state.name ? { name: state.name } : {}),
			...(state.rawInput !== undefined ? { rawInput: state.rawInput } : {}),
		};
		if (!state.started) {
			state.started = true;
			this.#sawTools = true;
			// The ACP wrapper is transport, not a second command. Only the authenticated
			// tools/call can request execution; the announcement alone never runs a tool.
			state.native = state.name === "call_mcp_tool" && this.#native?.observe(update.toolCallId, state.rawInput, false);
			if (!state.native) {
				this.#sink.tool({ ...base, phase: "start", status: state.status });
				this.#emit({ kind: "tool-start", id: update.toolCallId, title: state.title });
			}
		}
		if (state.status === "in_progress" || state.status === "pending") {
			if (this.#phase === "generating") this.#phase = "tool-running";
		}
		if (!state.ended && (state.status === "completed" || state.status === "failed")) {
			state.ended = true;
			if (this.#phase === "tool-running") this.#phase = "generating";
			if (state.native) {
				this.#native?.observe(update.toolCallId, state.rawInput, true);
				return;
			}
			const texts: string[] = [];
			const diffs: ToolDiff[] = [];
			for (const content of update.content ?? []) {
				if (content.type === "content" && content.content.type === "text") texts.push(content.content.text);
				else if (content.type === "diff") diffs.push({ path: content.path, oldText: content.oldText ?? undefined, newText: content.newText });
			}
			const output = texts.join("\n");
			const event: ToolEvent = {
				...base,
				phase: "end",
				status: state.status,
				output,
				...(diffs.length ? { diffs } : {}),
				...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
			};
			if (state.onEnd) {
				state.onEnd(event, false);
				delete state.onEnd;
			} else this.#sink.tool(event);
			this.#emit({ kind: "tool-end", id: update.toolCallId, title: state.title, status: state.status, output });
		}
	}

	/** `requestSignal` aborts when the agent withdraws the request (`$/cancel_request`). */
	async handlePermission(request: RequestPermissionRequest, requestSignal?: AbortSignal): Promise<RequestPermissionResponse> {
		if (this.#phase === "finished" || this.#phase === "cancelling" || requestSignal?.aborted) return { outcome: { outcome: "cancelled" } };
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		this.#permissionAbort.signal.addEventListener("abort", onAbort, { once: true });
		requestSignal?.addEventListener("abort", onAbort, { once: true });
		this.#openPermissions.add(controller);
		this.#sawEvent = true;
		const previous = this.#phase;
		this.#phase = "awaiting-permission";
		this.#pausedSince ??= Date.now();
		try {
			const response = await this.#ask(request, controller.signal);
			return controller.signal.aborted ? { outcome: { outcome: "cancelled" } } : response;
		} catch {
			return { outcome: { outcome: "cancelled" } };
		} finally {
			this.#permissionAbort.signal.removeEventListener("abort", onAbort);
			requestSignal?.removeEventListener("abort", onAbort);
			this.#openPermissions.delete(controller);
			if (this.#openPermissions.size === 0 && this.#pausedSince !== undefined) {
				this.#pausedTotal += Date.now() - this.#pausedSince;
				this.#pausedSince = undefined;
				this.#lastEventAt = Date.now();
			}
			if (this.#phase === "awaiting-permission") this.#phase = previous;
		}
	}

	#tick(): void {
		if (this.#phase === "finished" || this.#phase === "cancelling" || this.#pausedSince !== undefined) return;
		const now = Date.now();
		const t = this.#timeouts;
		const elapsed = now - this.#startedAt - this.#pausedTotal;
		if (t.turnMs > 0 && elapsed > t.turnMs) {
			void this.cancel(new AgyError("turn-timeout", `Antigravity turn exceeded the configured ${fmtSeconds(t.turnMs)} limit; it was cancelled`));
			return;
		}
		if (!this.#sawEvent) {
			if (t.firstEventMs > 0 && elapsed > t.firstEventMs) {
				void this.cancel(new AgyError("first-event-timeout", `Antigravity sent no event within ${fmtSeconds(t.firstEventMs)} of the prompt; the turn was cancelled`));
				return;
			}
		} else {
			const quiet = now - this.#lastEventAt;
			// Silence while Antigravity waits on its own running work is not inactivity.
			if (t.inactivityMs > 0 && quiet > t.inactivityMs && !this.waitingOn()) {
				void this.cancel(
					new AgyError(
						"inactivity-timeout",
						`Antigravity was silent for ${fmtSeconds(quiet)} while its process stayed alive; the turn was cancelled (timeouts.inactivityMs)`,
					),
				);
				return;
			}
		}
		const since = this.#sawEvent ? now - this.#lastEventAt : elapsed;
		if (t.quietNoticeMs > 0 && since > t.quietNoticeMs) {
			this.#quietNoticeShown = true;
			const waiting = this.waitingOn();
			const alive = this.#runtime.state !== "closed";
			this.#sink.status(
				waiting
					? `${waiting} · ${fmtSeconds(since)}`
					: `Antigravity quiet for ${fmtSeconds(since)} — runtime ${alive ? `alive (pid ${this.#runtime.pid})` : "not running"}; it may be retrying upstream`,
			);
		}
	}
}

/** Tools whose call ends at once while the work they start runs on in the background. */
const BACKGROUND_LAUNCHERS: Record<string, true> = { invoke_subagent: true, schedule: true, swarm: true, run_workflow: true };

function fmtSeconds(ms: number): string {
	const seconds = Math.round(ms / 1000);
	return seconds >= 120 ? `${Math.round(seconds / 60)}m` : `${seconds}s`;
}

