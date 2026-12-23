/**
 * Runtime pool and session lifecycle.
 *
 * - One `agy acp` process per (project cwd, process-level config); bounded by `maxProcesses`, idle
 *   processes are stopped after `idleShutdownMs`. Concurrent starts for one key share one spawn.
 * - One live Antigravity session per OMP session. A session never crosses projects.
 * - Restoration uses the official `session/resume` (or `session/load`) with the session id recorded
 *   on the OMP transcript. A branch whose history no longer matches the Antigravity session's head
 *   (a rewind, an edited message, a forked OMP session) forks the conversation after the turn the
 *   branch ends with (`session/fork` at that turn's message id); without one it starts a new session.
 * - One turn at a time per session; a cancelled turn that has not settled blocks the next one. A turn
 *   may span several OMP messages (steering, background waits): each split advances the digest chain.
 * - Every session gets the MCP servers OMP is configured with (`mcpServers` dep).
 */

import { createHash } from "node:crypto";
import type { Tool } from "@oh-my-pi/pi-ai";
import { NativeMcp, SERVER_NAME } from "./native-mcp.ts";
import { join } from "node:path";
import { AgyError, type AgyErrorRecord, asAgyError } from "../acp/errors.ts";
import type {
	ContentBlock,
	McpServer,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionConfigOption,
	SessionSetupResponse,
	SessionUpdate,
} from "../acp/types.ts";
import { type AgyConfig, processFingerprint } from "../config/schema.ts";
import type { Detached } from "../omp/provider.ts";
import type { DiagnosticSink } from "../diagnostics/logger.ts";
import { discoverRoster } from "../models/discovery.ts";
import { type ConfigState, readConfigState } from "../models/roster.ts";
import { applySelection, type SelectionTarget } from "../models/selection.ts";
import type { RosterStore } from "../models/store.ts";
import { resolveAgyBinary } from "../runtime/binary.ts";
import { AgyRuntime, type SessionSetup } from "../runtime/process.ts";
import { isRecord } from "../util/guards.ts";
import { readState, writeState } from "../util/store.ts";
import { ActiveTurn, type PermissionAsker, type TurnResult, type TurnSink } from "./turn.ts";

/** Stored on each OMP assistant message produced by this extension (AssistantMessage.providerPayload). */
export interface AgyPayload {
	type: "ompAntigravityAcp";
	v: 1;
	sessionId: string;
	cwd: string;
	/** Digest chain over the prompts delivered to the Antigravity session, ending with this turn's. */
	digest: string;
	turns: number;
	/** The OMP branch history from before this conversation was handed over to it. */
	history?: true;
	/** agy message id (`step-N`) of the last turn: forking after it reproduces this conversation state. */
	messageId?: string;
}

export function isAgyPayload(value: unknown): value is AgyPayload {
	return (
		isRecord(value) &&
		value.type === "ompAntigravityAcp" &&
		value.v === 1 &&
		typeof value.sessionId === "string" &&
		typeof value.cwd === "string" &&
		typeof value.digest === "string" &&
		typeof value.turns === "number" &&
		(value.history === undefined || value.history === true) &&
		(value.messageId === undefined || typeof value.messageId === "string")
	);
}

/** Digest input for the part of a turn that continues in a new OMP message without new input. */
const CONTINUED: ContentBlock[] = [{ type: "text", text: "\u0000continued" }];

/** How a whole Antigravity turn ended, with the payload for the OMP message that shows its end. */
export type TurnOutcome = TurnResult & { payload: AgyPayload };

/** A turn running in a session: its handle, and the result once the whole Antigravity turn ends. */
export interface TurnRun {
	turn: ActiveTurn;
	done: Promise<TurnOutcome>;
}

export const GENESIS_DIGEST = "genesis";

export function chainDigest(previous: string, prompt: readonly ContentBlock[]): string {
	return createHash("sha256").update(previous).update("\n").update(JSON.stringify(prompt)).digest("hex").slice(0, 32);
}

export type SessionPhase = "idle" | "configuring" | "running" | "closed";

export type SessionOrigin = "new" | "resume" | "load" | "fork";

/** A host's read-only view of workers launched by this ACP conversation. */
export interface WorkerObserver {
	readonly count: number;
	summary(): string[];
	update(event: SessionUpdate): void;
	close(): void;
}

export class LiveSession {
	readonly ompSessionId: string;
	readonly agySessionId: string;
	readonly cwd: string;
	readonly runtime: AgyRuntime;
	readonly origin: SessionOrigin;
	state: ConfigState;
	phase: SessionPhase = "idle";
	usage: { used: number; size: number } | undefined;
	title: string | undefined;
	commands: Array<{ name: string; description?: string }> = [];
	turn: ActiveTurn | undefined;
	/** OMP may submit the next message before ACP acknowledges Esc. */
	turnDone: Promise<TurnOutcome> | undefined;
	workers?: WorkerObserver;
	native?: NativeMcp;
	/** Input the running turn's current OMP message answers (not yet in `digest`). */
	segment: ContentBlock[] = [];
	unsettled: Promise<unknown> | undefined;
	digest: string;
	turns: number;
	/** Explicitly attached by the user (`/antigravity attach`): reused for the next turn whatever the branch says. */
	attached = false;
	/** Text of the last OMP-history handoff delivered to this conversation (never sent twice). */
	lastHandoff: string | undefined;
	lastTodoHandoff: string | undefined;
	/** Whether the OMP branch history from before this conversation was handed over to it. */
	historyComplete: boolean;
	readonly #detach: () => void;
	readonly #onContextWindow: (modelId: string, size: number) => void;
	readonly #onInfo: (session: LiveSession) => void;

	constructor(init: {
		ompSessionId: string;
		agySessionId: string;
		cwd: string;
		runtime: AgyRuntime;
		origin: SessionOrigin;
		setup: SessionSetupResponse;
		digest: string;
		turns: number;
		history: boolean;
		onConfig: (options: readonly SessionConfigOption[]) => void;
		onContextWindow: (modelId: string, size: number) => void;
		onInfo: (session: LiveSession) => void;
	}) {
		this.ompSessionId = init.ompSessionId;
		this.agySessionId = init.agySessionId;
		this.cwd = init.cwd;
		this.runtime = init.runtime;
		this.origin = init.origin;
		this.state = readConfigState(init.setup.configOptions);
		this.digest = init.digest;
		this.turns = init.turns;
		this.historyComplete = init.history;
		this.#onContextWindow = init.onContextWindow;
		this.#onInfo = init.onInfo;
		this.#detach = init.runtime.attach(init.agySessionId, {
			onUpdate: update => this.#onUpdate(update, init.onConfig),
			onPermission: (request, signal) => this.#onPermission(request, signal),
		});
	}

	#onUpdate(update: SessionUpdate, onConfig: (options: readonly SessionConfigOption[]) => void): void {
		const before = { mode: this.state.mode, title: this.title };
		switch (update.sessionUpdate) {
			case "config_option_update":
				this.state = readConfigState(update.configOptions);
				onConfig(update.configOptions);
				break;
			case "current_mode_update":
				this.state = { ...this.state, mode: update.currentModeId };
				break;
			case "usage_update":
				this.usage = { used: update.used, size: update.size };
				if (this.turn && this.state.model) this.#onContextWindow(this.state.model, update.size);
				break;
			case "session_info_update":
				if (update.title) this.title = update.title;
				break;
			case "available_commands_update":
				this.commands = update.availableCommands;
				break;
		}
		if (before.mode !== this.state.mode || before.title !== this.title) this.#onInfo(this);
		this.workers?.update(update);
		this.turn?.handleUpdate(update);
	}

	async #onPermission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
		const turn = this.turn;
		// Outside a turn nobody is watching: never approve.
		if (!turn || signal.aborted) return { outcome: { outcome: "cancelled" } };
		// `signal` aborts on the agent's $/cancel_request; the turn's dialog then resolves cancelled.
		const cancelled = Promise.withResolvers<RequestPermissionResponse>();
		const onAbort = () => cancelled.resolve({ outcome: { outcome: "cancelled" } });
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([turn.handlePermission(request, signal), cancelled.promise]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	detach(): void {
		this.#detach();
		this.workers?.close();
		this.native?.close();
		this.phase = "closed";
	}
}

interface HeadRecord {
	cwd: string;
	digest: string;
	turns: number;
	updatedAt: string;
}

const MAX_HEADS = 500;

export interface ManagerDeps {
	clientVersion: string;
	diagnostics: DiagnosticSink;
	stateDir: string;
	roster: RosterStore;
	recordError(error: AgyErrorRecord): void;
	/** The conversation's title or mode changed (Antigravity's own updates, or a selection here). */
	onSessionInfo?(session: LiveSession): void;
	observeWorkers?(session: LiveSession): WorkerObserver | undefined;
	/** MCP servers for Antigravity sessions in `cwd` (OMP's own MCP configuration); none when absent. */
	mcpServers?(cwd: string, config: AgyConfig, runtime: AgyRuntime): Promise<McpServer[]>;
	/** Test seam: run this argv instead of the resolved `agy acp`. */
	commandOverride?: string[];
}

export interface PrepareResult {
	session: LiveSession;
	/**
	 * Why a new Antigravity conversation replaced the one the branch pointed at. Diagnostics only:
	 * the provider hands the OMP history over to the new conversation instead of showing these.
	 */
	reasons: string[];
}

export class SessionManager {
	readonly #deps: ManagerDeps;
	readonly #runtimes = new Map<string, AgyRuntime>();
	readonly #starting = new Map<string, Promise<AgyRuntime>>();
	readonly #sessions = new Map<string, LiveSession>();
	readonly #preparing = new Map<string, Promise<PrepareResult>>();
	readonly #modeOverrides = new Map<string, string>();
	/** Turns running between two OMP replies, per OMP session. Kept here: OMP may load the provider module twice. */
	readonly detached = new Map<string, Detached>();
	/** Streaming replies that can take steering now, per OMP session. */
	readonly steerable = new Map<string, (blocks: ContentBlock[]) => boolean>();
	/**
	 * Inputs already delivered, per OMP session: key → whether that turn ran Antigravity tools. Kept
	 * outside LiveSession so a re-run of the same input (OMP /retry or recovery removing the reply) is
	 * judged even when the branch no longer matches the live session.
	 */
	readonly #delivered = new Map<string, Map<string, boolean>>();
	readonly #headsPath: string;
	#heads: Record<string, HeadRecord>;
	#sweeper: Timer | undefined;
	#refreshing: Promise<void> | undefined;

	constructor(deps: ManagerDeps) {
		this.#deps = deps;
		this.#headsPath = join(deps.stateDir, "sessions.json");
		const stored = readState(this.#headsPath);
		this.#heads = isRecord(stored) ? (stored as Record<string, HeadRecord>) : {};
	}

	get runtimes(): readonly AgyRuntime[] {
		return [...this.#runtimes.values()];
	}
	get sessions(): readonly LiveSession[] {
		return [...this.#sessions.values()];
	}
	session(ompSessionId: string): LiveSession | undefined {
		return this.#sessions.get(ompSessionId);
	}

	// ---- runtime pool -------------------------------------------------------------------------

	async acquire(cwd: string, config: AgyConfig): Promise<AgyRuntime> {
		const key = `${cwd}\u0000${processFingerprint(config)}`;
		const existing = this.#runtimes.get(key);
		if (existing?.authFailed && !this.#busy(existing)) await this.stopRuntime(existing);
		else if (existing && existing.state === "ready") {
			existing.touch();
			return existing;
		}
		const starting = this.#starting.get(key);
		if (starting) return starting;
		const start = (async () => {
			await this.#makeRoom(config.maxProcesses);
			const binary = resolveAgyBinary(config.agyPath);
			const runtime = await AgyRuntime.start({
				key,
				binary,
				cwd,
				config,
				diagnostics: this.#deps.diagnostics,
				clientVersion: this.#deps.clientVersion,
				...(this.#deps.commandOverride ? { commandOverride: this.#deps.commandOverride } : {}),
			});
			this.#runtimes.set(key, runtime);
			runtime.onExit(error => {
				if (this.#runtimes.get(key) === runtime) this.#runtimes.delete(key);
				for (const session of this.#sessions.values()) {
					if (session.runtime === runtime) {
						session.detach();
						this.#sessions.delete(session.ompSessionId);
					}
				}
				if (!runtime.stopping) this.#deps.recordError(error.toRecord());
			});
			this.#ensureSweeper(config.idleShutdownMs);
			return runtime;
		})();
		this.#starting.set(key, start);
		try {
			return await start;
		} catch (error) {
			const agyError = asAgyError(error, "runtime-unavailable");
			this.#deps.recordError(agyError.toRecord());
			throw agyError;
		} finally {
			this.#starting.delete(key);
		}
	}

	#busy(runtime: AgyRuntime): boolean {
		for (const session of this.#sessions.values()) {
			if (session.runtime === runtime && (session.turn || session.unsettled || session.workers?.count || session.phase === "configuring")) return true;
		}
		return false;
	}

	async #makeRoom(maxProcesses: number): Promise<void> {
		const live = [...this.#runtimes.values()].filter(r => r.state !== "closed");
		if (live.length + this.#starting.size < maxProcesses) return;
		const victim = live.filter(r => !this.#busy(r)).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
		if (!victim) {
			throw new AgyError("busy", `All ${maxProcesses} Antigravity runtimes are running turns (maxProcesses). Wait for one to finish or raise "maxProcesses".`);
		}
		await this.stopRuntime(victim);
	}

	#ensureSweeper(idleShutdownMs: number): void {
		if (this.#sweeper || idleShutdownMs <= 0) return;
		this.#sweeper = setInterval(() => {
			const now = Date.now();
			for (const runtime of this.#runtimes.values()) {
				if (!this.#busy(runtime) && now - runtime.lastUsedAt > idleShutdownMs) void this.stopRuntime(runtime);
			}
			if (this.#runtimes.size === 0) {
				clearInterval(this.#sweeper);
				this.#sweeper = undefined;
			}
		}, Math.min(60_000, Math.max(1_000, Math.floor(idleShutdownMs / 4))));
		this.#sweeper.unref?.();
	}

	async stopRuntime(runtime: AgyRuntime): Promise<void> {
		for (const session of this.#sessions.values()) {
			if (session.runtime === runtime) {
				session.detach();
				this.#sessions.delete(session.ompSessionId);
			}
		}
		if (this.#runtimes.get(runtime.key) === runtime) this.#runtimes.delete(runtime.key);
		await runtime.shutdown();
	}

	async shutdownAll(): Promise<void> {
		clearInterval(this.#sweeper);
		this.#sweeper = undefined;
		await Promise.allSettled([...this.#runtimes.values()].map(runtime => this.stopRuntime(runtime)));
	}

	// ---- discovery ------------------------------------------------------------------------------

	/** Full discovery on the runtime for `cwd`; replaces the roster. Concurrent calls share one run. */
	refreshRoster(cwd: string, config: AgyConfig): Promise<void> {
		this.#refreshing ??= (async () => {
			try {
				const runtime = await this.acquire(cwd, config);
				const roster = await discoverRoster(runtime, cwd);
				const previous = this.#deps.roster.roster;
				const reason =
					previous?.agentVersion && previous.agentVersion !== roster.agentVersion
						? `runtime updated ${previous.agentVersion} → ${roster.agentVersion}`
						: "discovery";
				this.#deps.roster.replace(roster, reason);
			} catch (error) {
				const agyError = asAgyError(error, "protocol");
				this.#deps.recordError(agyError.toRecord());
				throw agyError;
			} finally {
				this.#refreshing = undefined;
			}
		})();
		return this.#refreshing;
	}

	// ---- sessions -------------------------------------------------------------------------------

	/**
	 * Refuse re-sending an OMP input whose earlier delivery ran Antigravity tools: that turn may have
	 * changed files or run commands, so repeating it is not safe. A delivery without tool activity
	 * (e.g. an upstream error before any output) may be sent again, like any provider retry.
	 */
	assertNotDelivered(ompSessionId: string, inputKey: string): void {
		if (this.#delivered.get(ompSessionId)?.get(inputKey) === true) {
			throw new AgyError(
				"replay-refused",
				"Antigravity already ran tools for this message, so it is not sent again automatically. Send a new message to continue.",
			);
		}
	}

	#markDelivered(ompSessionId: string, inputKey: string, sideEffects: boolean): void {
		const keys = this.#delivered.get(ompSessionId) ?? new Map<string, boolean>();
		keys.set(inputKey, sideEffects || keys.get(inputKey) === true);
		if (keys.size > 64) {
			const oldest = keys.keys().next().value;
			if (oldest !== undefined) keys.delete(oldest);
		}
		this.#delivered.set(ompSessionId, keys);
	}

	/** The live session (of another OMP session) already bound to an Antigravity conversation. */
	#holder(agySessionId: string, except: string): LiveSession | undefined {
		for (const session of this.#sessions.values()) {
			if (session.agySessionId === agySessionId && session.ompSessionId !== except) return session;
		}
		return undefined;
	}

	/**
	 * The live session for an OMP session, created or restored as needed. `payload` is the newest
	 * Antigravity payload on the OMP branch being continued (undefined when none).
	 */
	prepare(ompSessionId: string, cwd: string, payload: AgyPayload | undefined, config: AgyConfig, workspace: readonly string[] = [], tools: readonly Tool[] = []): Promise<PrepareResult> {
		const inflight = this.#preparing.get(ompSessionId);
		if (inflight) return inflight;
		const run = this.#prepare(ompSessionId, cwd, payload, config, workspace, tools).finally(() => this.#preparing.delete(ompSessionId));
		this.#preparing.set(ompSessionId, run);
		return run;
	}

	async #prepare(ompSessionId: string, cwd: string, payload: AgyPayload | undefined, config: AgyConfig, workspace: readonly string[], tools: readonly Tool[]): Promise<PrepareResult> {
		const reasons: string[] = [];
		let current = this.#sessions.get(ompSessionId);
		if (current?.turn?.phase === "cancelling") {
			await current.turnDone;
			current = this.#sessions.get(ompSessionId);
		}
		/** The branch ends past (or beside) where the conversation is now: continue from its own turn. */
		let diverged = false;
		if (current) {
			if (current.turn) throw new AgyError("busy", "An Antigravity turn is already running in this session");
			const sameRuntime = current.runtime.state === "ready" && current.cwd === cwd;
			const sameHead =
				current.attached ||
				(payload ? payload.sessionId === current.agySessionId && payload.digest === current.digest : current.turns === 0);
			if (sameRuntime && sameHead) return { session: current, reasons };
			this.#drop(current);
			if (sameRuntime && !sameHead) {
				diverged = true;
				reasons.push("This branch no longer matches the running Antigravity conversation.");
			}
		}
		const runtime = await this.acquire(cwd, config);
		const caps = runtime.initialize.agentCapabilities;
		const setup = { mcpServers: await this.#mcpServers(cwd, config, runtime), additionalDirectories: workspace, tools };
		if (tools.length && !caps?.mcpCapabilities?.http) throw new AgyError("protocol", "OMP tools require an Antigravity runtime with HTTP MCP support.");
		if (tools.length && setup.mcpServers.some(s => s.name === SERVER_NAME)) throw new AgyError("protocol", `MCP server name ${SERVER_NAME} is reserved for OMP tools.`);

		if (payload && config.restoreSessions) {
			const head = this.#heads[payload.sessionId];
			if (payload.cwd !== cwd) {
				reasons.push(`The previous Antigravity conversation belongs to ${payload.cwd}; starting a new one for ${cwd}.`);
			} else if (diverged || this.#holder(payload.sessionId, ompSessionId) || (head && head.digest !== payload.digest)) {
				// Rewound, edited or forked in OMP: Antigravity forks its conversation after the same turn.
				if (!diverged) reasons.push("This branch diverged from the Antigravity conversation, or another OMP session uses it.");
				if (payload.messageId && caps?.sessionCapabilities?.fork) {
					try {
						const forked = await this.#open(ompSessionId, cwd, runtime, "fork", payload, setup);
						await this.#configureOrDrop(forked, this.#modeOverrides.get(ompSessionId) ?? config.mode);
						this.#deps.diagnostics.event("session_forked", { ompSessionId, from: payload.sessionId, to: forked.agySessionId, reasons });
						return { session: forked, reasons };
					} catch (error) {
						reasons.push(`Could not fork Antigravity conversation ${payload.sessionId.slice(0, 8)} (${asAgyError(error).message}); starting a new session.`);
					}
				} else {
					reasons.push("The branch's last Antigravity turn has no fork point; starting a new session.");
				}
			} else {
				const resume = caps?.sessionCapabilities?.resume ? "resume" : caps?.loadSession ? "load" : undefined;
				if (!resume) {
					reasons.push("This Antigravity runtime supports neither session/resume nor session/load; starting a new session (earlier turns are not carried over).");
				} else {
					let restored: LiveSession | undefined;
					try {
						restored = await this.#open(ompSessionId, cwd, runtime, resume, payload, setup);
					} catch (error) {
						reasons.push(`Could not restore Antigravity conversation ${payload.sessionId.slice(0, 8)} (${asAgyError(error).message}); starting a new session.`);
					}
					if (restored) {
						await this.#configureOrDrop(restored, this.#modeOverrides.get(ompSessionId) ?? config.mode);
						return { session: restored, reasons };
					}
				}
			}
		} else if (payload && !config.restoreSessions) {
			reasons.push("Session restoration is disabled (restoreSessions: false); starting a new Antigravity session.");
		}
		const session = await this.#open(ompSessionId, cwd, runtime, "new", undefined, setup);
		await this.#configureOrDrop(session, this.#modeOverrides.get(ompSessionId) ?? config.mode);
		if (reasons.length) this.#deps.diagnostics.event("session_replaced", { ompSessionId, reasons });
		return { session, reasons };
	}

	/** Apply the session mode; a session whose mode could not be confirmed is never reused. */
	async #configureOrDrop(session: LiveSession, mode: string | undefined): Promise<void> {
		try {
			await this.#applyMode(session, mode);
		} catch (error) {
			this.#drop(session);
			throw error;
		}
		this.#deps.onSessionInfo?.(session);
	}

	/** Bind an existing Antigravity conversation of this project to an OMP session (`/antigravity attach`). */
	async attach(ompSessionId: string, cwd: string, agySessionId: string, config: AgyConfig): Promise<LiveSession> {
		const current = this.#sessions.get(ompSessionId);
		if (current?.turn) throw new AgyError("busy", "An Antigravity turn is running in this session");
		const runtime = await this.acquire(cwd, config);
		const caps = runtime.initialize.agentCapabilities;
		if (caps?.sessionCapabilities?.list) {
			const listed = await runtime.listSessions(cwd);
			const match = listed.sessions.find(s => s.sessionId === agySessionId);
			if (!match) throw new AgyError("protocol", `No Antigravity conversation ${agySessionId} is recorded for ${cwd} (see /antigravity sessions)`);
			if (match.cwd !== cwd) throw new AgyError("protocol", `Antigravity conversation ${agySessionId} belongs to ${match.cwd}, not ${cwd}`);
		}
		const how = caps?.sessionCapabilities?.resume ? "resume" : caps?.loadSession ? "load" : undefined;
		if (!how) throw new AgyError("protocol", "This Antigravity runtime supports neither session/resume nor session/load");
		if (this.#holder(agySessionId, ompSessionId)) throw new AgyError("busy", `Antigravity conversation ${agySessionId} is attached to another OMP session`);
		if (current) this.#drop(current);
		const session = await this.#open(
			ompSessionId,
			cwd,
			runtime,
			how,
			{
				type: "ompAntigravityAcp",
				v: 1,
				sessionId: agySessionId,
				cwd,
				digest: GENESIS_DIGEST,
				turns: 0,
			},
			{ mcpServers: await this.#mcpServers(cwd, config, runtime) },
		);
		session.attached = true;
		await this.#configureOrDrop(session, this.#modeOverrides.get(ompSessionId) ?? config.mode);
		return session;
	}

	/** Per-OMP-session mode chosen with `/antigravity mode`; applied now if a session is live, and on every (re)open. */
	async setModeOverride(ompSessionId: string, mode: string): Promise<void> {
		this.#modeOverrides.set(ompSessionId, mode);
		const session = this.#sessions.get(ompSessionId);
		if (!session) return;
		await this.#applyMode(session, mode);
		this.#deps.onSessionInfo?.(session);
	}

	/** OMP now requests this session's replies under another id: a mode chosen before still applies. */
	carryMode(from: string, to: string): void {
		const mode = this.#modeOverrides.get(from);
		if (mode !== undefined && !this.#modeOverrides.has(to)) this.#modeOverrides.set(to, mode);
	}

	async #open(
		ompSessionId: string,
		cwd: string,
		runtime: AgyRuntime,
		origin: SessionOrigin,
		payload: AgyPayload | undefined,
		setup: SessionSetup & { tools?: readonly Tool[] },
	): Promise<LiveSession> {
		const native = setup.tools?.length ? new NativeMcp(setup.tools) : undefined;
		try {
			const params = native ? { ...setup, mcpServers: [...(setup.mcpServers ?? []), native.descriptor] } : setup;
			const session = await this.#connect(ompSessionId, cwd, runtime, origin, payload, params);
			session.native = native;
			return session;
		} catch (error) {
			native?.close();
			throw error;
		}
	}

	async #connect(
		ompSessionId: string,
		cwd: string,
		runtime: AgyRuntime,
		origin: SessionOrigin,
		payload: AgyPayload | undefined,
		sessionSetup: SessionSetup,
	): Promise<LiveSession> {
		let setup: SessionSetupResponse;
		let agySessionId: string;
		if (origin === "new") {
			const created = await runtime.newSession(cwd, sessionSetup);
			setup = created;
			agySessionId = created.sessionId;
		} else if (origin === "fork") {
			if (!payload?.messageId) throw new Error("fork without a message id");
			const forked = await runtime.forkSession(payload.sessionId, cwd, payload.messageId, sessionSetup);
			setup = forked;
			agySessionId = forked.sessionId;
		} else {
			if (!payload) throw new Error("restore without payload");
			agySessionId = payload.sessionId;
			// session/load replays history as notifications; nothing is attached yet, so it is dropped.
			setup = origin === "resume" ? await runtime.resumeSession(agySessionId, cwd, sessionSetup) : await runtime.loadSession(agySessionId, cwd, sessionSetup);
		}
		if (setup.configOptions) this.#deps.roster.merge(setup.configOptions);
		const session = new LiveSession({
			ompSessionId,
			agySessionId,
			cwd,
			runtime,
			origin,
			setup,
			digest: payload?.digest ?? GENESIS_DIGEST,
			turns: payload?.turns ?? 0,
			history: payload?.history === true,
			onConfig: options => this.#deps.roster.merge(options),
			onContextWindow: (modelId, size) => this.#deps.roster.noteContextWindow(modelId, size),
			onInfo: live => this.#deps.onSessionInfo?.(live),
		});
		session.workers = this.#deps.observeWorkers?.(session);
		this.#sessions.set(ompSessionId, session);
		return session;
	}

	async #applyMode(session: LiveSession, mode: string | undefined): Promise<void> {
		if (!mode || session.state.mode === mode) return;
		const modeId = this.#deps.roster.roster?.modeConfigId;
		if (!modeId) throw new AgyError("model-selection", `Mode "${mode}" cannot be applied: the runtime advertises no mode option`);
		session.state = readConfigState(await session.runtime.setConfigOption(session.agySessionId, modeId, mode));
		if (session.state.mode !== mode) throw new AgyError("model-selection", `Antigravity did not confirm mode "${mode}" (it reports "${session.state.mode ?? "?"}")`);
	}

	async select(session: LiveSession, target: SelectionTarget): Promise<void> {
		session.phase = "configuring";
		try {
			session.state = await applySelection(session.runtime, session.agySessionId, this.#deps.roster.roster, session.state, target);
		} finally {
			session.phase = "idle";
		}
	}

	/** Run one turn to its end. The caller has already selected the model. */
	async runTurn(
		session: LiveSession,
		prompt: ContentBlock[],
		inputKey: string,
		sink: TurnSink,
		ask: PermissionAsker,
		signal: AbortSignal | undefined,
		config: AgyConfig,
	): Promise<TurnOutcome> {
		return (await this.startTurn(session, prompt, inputKey, sink, ask, signal, config)).done;
	}

	/**
	 * End the current OMP message of `session`'s running turn here: the digest takes the input it
	 * answered, and the rest of the turn answers `next` (steering sent into the turn) or continues
	 * without new input. Returns the payload for the message that ends.
	 */
	splitTurn(session: LiveSession, next: ContentBlock[] | undefined, inputKey?: string): AgyPayload {
		const turn = session.turn;
		if (!turn) throw new AgyError("busy", "No running Antigravity turn to continue");
		session.digest = chainDigest(session.digest, session.segment);
		session.turns += 1;
		session.segment = next ?? CONTINUED;
		if (inputKey) this.#markDelivered(session.ompSessionId, inputKey, true);
		this.#recordHead(session);
		// Steering starts a new agy turn, so the part before it is a fork point; a background wait is not.
		return this.#payload(session, next ? turn.lastMessageId : undefined);
	}

	/** Input sent into the running turn after it moved to a new OMP message (it answers both). */
	extendSegment(session: LiveSession, blocks: ContentBlock[], inputKey: string): void {
		session.segment = session.segment === CONTINUED ? blocks : [...session.segment, ...blocks];
		this.#markDelivered(session.ompSessionId, inputKey, true);
	}

	/**
	 * The conversation as an interrupted reply leaves it. An interrupted turn does not move the
	 * digest, so the next input continues this conversation.
	 */
	interruptedPayload(session: LiveSession): AgyPayload {
		return this.#payload(session, session.turn?.lastMessageId);
	}

	#payload(session: LiveSession, messageId: string | undefined): AgyPayload {
		return {
			type: "ompAntigravityAcp",
			v: 1,
			sessionId: session.agySessionId,
			cwd: session.cwd,
			digest: session.digest,
			turns: session.turns,
			...(session.historyComplete ? { history: true } : {}),
			...(messageId ? { messageId } : {}),
		};
	}

	/** Start one turn; `done` settles when the whole Antigravity turn ends (it may span OMP messages). */
	async startTurn(
		session: LiveSession,
		prompt: ContentBlock[],
		inputKey: string,
		sink: TurnSink,
		ask: PermissionAsker,
		signal: AbortSignal | undefined,
		config: AgyConfig,
	): Promise<TurnRun> {
		if (session.turn) throw new AgyError("busy", "An Antigravity turn is already running in this session");
		this.assertNotDelivered(session.ompSessionId, inputKey);
		if (session.unsettled) {
			sink.status("Antigravity: waiting for the previous cancelled turn to settle…");
			const settled = await Promise.race([session.unsettled.then(() => true), Bun.sleep(config.timeouts.cancelGraceMs).then(() => false)]);
			sink.status(undefined);
			if (!settled) {
				throw new AgyError("busy", "The previous Antigravity turn has not finished cancelling. Try again shortly, or run `/antigravity restart`.");
			}
			session.unsettled = undefined;
			// Two replies can wait here: the one the user aborted must not take the turn of the next.
			if (signal?.aborted) throw new AgyError("cancelled", "Cancelled before the prompt was sent");
			if (session.turn) throw new AgyError("busy", "An Antigravity turn is already running in this session");
		}
		const turn = new ActiveTurn(session.runtime, session.agySessionId, sink, config.timeouts, ask, session.native);
		session.turn = turn;
		session.segment = prompt;
		session.phase = "running";
		// Conservatively marked as side-effecting while the turn runs; settled from the result below.
		this.#markDelivered(session.ompSessionId, inputKey, true);
		session.runtime.touch();
		const done = (async () => {
			try {
				const result = await turn.run(prompt, signal);
				// A turn that ran no tools may be sent again; split turns stay marked (steering went in).
				if (session.segment === prompt) this.#delivered.get(session.ompSessionId)?.set(inputKey, result.sawTools);
				// A cancelled turn does not change the conversation's identity: OMP drops an interrupted turn
				// without output from its branch, so the next turn must still match this session.
				if (result.outcome !== "cancelled") {
					session.digest = chainDigest(session.digest, session.segment);
					session.turns += 1;
				}
				if (result.unsettled) {
					session.unsettled = result.unsettled;
					void result.unsettled.then(() => {
						if (session.unsettled === result.unsettled) session.unsettled = undefined;
					});
				}
				this.#recordHead(session);
				if (result.error && result.error.kind !== "cancelled") this.#deps.recordError(result.error.toRecord());
				return { ...result, payload: this.#payload(session, result.outcome === "completed" ? turn.lastMessageId : undefined) };
			} finally {
				session.turn = undefined;
				session.turnDone = undefined;
				session.segment = [];
				session.attached = false;
				session.phase = session.runtime.state === "closed" ? "closed" : "idle";
				session.runtime.touch();
			}
		})();
		session.turnDone = done;
		return { turn, done };
	}

	#recordHead(session: LiveSession): void {
		this.#heads[session.agySessionId] = { cwd: session.cwd, digest: session.digest, turns: session.turns, updatedAt: new Date().toISOString() };
		const ids = Object.keys(this.#heads);
		if (ids.length > MAX_HEADS) {
			ids.sort((a, b) => (this.#heads[a]?.updatedAt ?? "").localeCompare(this.#heads[b]?.updatedAt ?? ""));
			for (const id of ids.slice(0, ids.length - MAX_HEADS)) delete this.#heads[id];
		}
		try {
			writeState(this.#headsPath, this.#heads);
		} catch {
			// Losing the head record only weakens divergence detection; the turn itself succeeded.
		}
	}

	async #mcpServers(cwd: string, config: AgyConfig, runtime: AgyRuntime): Promise<McpServer[]> {
		return (await this.#deps.mcpServers?.(cwd, config, runtime)) ?? [];
	}

	#drop(session: LiveSession): void {
		session.detach();
		this.#sessions.delete(session.ompSessionId);
	}

	/** Forget the live session for an OMP session (switch/shutdown). The Antigravity conversation stays on disk. */
	release(ompSessionId: string): void {
		const session = this.#sessions.get(ompSessionId);
		if (!session) return;
		if (session.turn) void session.turn.cancel(new AgyError("cancelled", "OMP session closed"));
		this.#drop(session);
	}
}
