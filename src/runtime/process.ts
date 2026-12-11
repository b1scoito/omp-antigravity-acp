/**
 * One managed `agy acp` subprocess speaking ACP v1 over stdio.
 *
 * Lifecycle: spawn → initialize (version + capability check) → ready → (idle shutdown | exit).
 * stdout carries protocol traffic only; stderr is kept in a bounded ring for diagnostics.
 * The runtime exits on stdin EOF (verified with agy 1.5.29), so a crashed host leaves no orphan;
 * a process-exit hook additionally kills every live child.
 */

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyError, asAgyError } from "../acp/errors.ts";
import { InboundRequestError, JsonRpcPeer } from "../acp/transport.ts";
import {
	ACP_PROTOCOL_VERSION,
	type ContentBlock,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsResponse,
	type McpServer,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	RpcErrorCode,
	type SessionConfigOption,
	type SessionSetupResponse,
	type SessionUpdate,
} from "../acp/types.ts";
import type { AgyConfig } from "../config/schema.ts";
import type { DiagnosticSink } from "../diagnostics/logger.ts";
import { isRecord } from "../util/guards.ts";
import type { ResolvedBinary } from "./binary.ts";
import {
	parseConfigOptions,
	parseInitialize,
	parseListSessions,
	parsePermissionRequest,
	parsePromptResponse,
	parseSessionNotification,
	parseSessionSetup,
} from "./parse.ts";


/** What a session is opened with besides its working directory. */
export interface SessionSetup {
	mcpServers?: readonly McpServer[];
	/** Workspace roots besides `cwd` (OMP's `/add-dir`, `--add-dir`). */
	additionalDirectories?: readonly string[];
}
export const CLIENT_NAME = "omp-antigravity-acp";

export interface SessionListener {
	onUpdate(update: SessionUpdate): void;
	onPermission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
}

export interface RuntimeLaunch {
	key: string;
	binary: ResolvedBinary;
	cwd: string;
	config: AgyConfig;
	diagnostics: DiagnosticSink;
	clientVersion: string;
	/** Test seam: argv to run instead of `[binary, "acp", ...]`. */
	commandOverride?: string[];
}

export type RuntimeState = "starting" | "ready" | "closed";

const STDERR_MAX_LINES = 200;
const STDERR_MAX_LINE = 2_000;

const live = new Set<AgyRuntime>();
let exitHookInstalled = false;

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", () => {
		for (const runtime of live) runtime.killNow();
	});
}

/** Environment for the child: the host's, minus OMP-internal and denied names. */
export function buildChildEnv(config: AgyConfig, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const deny = new Set(config.envDeny);
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(source)) {
		if (value === undefined) continue;
		if (deny.has(name)) continue;
		if (name.startsWith("PI_") || name.startsWith("OMP_")) continue;
		env[name] = value;
	}
	if (config.disableAutoUpdate) env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
	return env;
}

/** agy's own log for one runtime process (default data directory), if present. */
function agyLogFor(pid: number | undefined): string | undefined {
	if (!pid) return undefined;
	const directory = join(homedir(), ".gemini", "antigravity-cli", "log");
	try {
		const name = readdirSync(directory).find(file => file.startsWith("acp-server-") && file.endsWith(`-${pid}.log`));
		if (!name) return undefined;
		const path = join(directory, name);
		const size = statSync(path).size;
		// Only the first part is needed: sign-in happens at boot.
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
			readSync(fd, buffer, 0, buffer.length, 0);
			return buffer.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/**
 * Actionable advice for ACP `auth_required`. Reads agy's own boot log only to recognise the macOS
 * keychain failure (`security` exit 36: user interaction not allowed); no credential is read.
 */
export function authHint(pid: number | undefined, log = agyLogFor(pid)): string {
	if (log && /Failed to load stored token from keyring[^\n]*exit status 36/.test(log)) {
		return "agy could not read its saved login from the macOS keychain in this process (keychain access refused: `security` exit 36). This happens when OMP runs in a terminal detached from your login session, such as a shell that outlived its terminal app, SSH, or a tmux server started elsewhere. Run `agy models` in the same terminal to confirm, then start OMP from a new terminal window (or run `security unlock-keychain` in this one and send your message again)";
	}
	return "Run `agy models` in the same terminal you start OMP from; if it asks you to sign in, sign in there (`agy login`), then send your message again";
}

export function buildAcpArgs(config: AgyConfig): string[] {
	return [
		"acp",
		...(config.sandbox ? ["--sandbox"] : []),
		...(config.dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []),
		...config.agyArgs,
	];
}

export class AgyRuntime {
	readonly key: string;
	readonly cwd: string;
	readonly launch: RuntimeLaunch;
	readonly startedAt = Date.now();
	#state: RuntimeState = "starting";
	#child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	#peer: JsonRpcPeer | undefined;
	#init: InitializeResponse | undefined;
	readonly #listeners = new Map<string, SessionListener>();
	readonly #stderr: string[] = [];
	readonly #exitCallbacks = new Set<(error: AgyError) => void>();
	#exitError: AgyError | undefined;
	#exitCode: number | null | undefined;
	#lastUsedAt = Date.now();
	readonly #warnings: string[] = [];
	#stopping = false;
	#authFailed = false;

	private constructor(launch: RuntimeLaunch) {
		this.launch = launch;
		this.key = launch.key;
		this.cwd = launch.cwd;
	}

	static async start(launch: RuntimeLaunch): Promise<AgyRuntime> {
		const runtime = new AgyRuntime(launch);
		await runtime.#start();
		return runtime;
	}

	get state(): RuntimeState {
		return this.#state;
	}
	get pid(): number | undefined {
		return this.#child?.pid;
	}
	get initialize(): InitializeResponse {
		if (!this.#init) throw new AgyError("protocol", "Runtime is not initialized");
		return this.#init;
	}
	get exitError(): AgyError | undefined {
		return this.#exitError;
	}
	get exitCode(): number | null | undefined {
		return this.#exitCode;
	}
	/** agy signs in only at boot; a runtime that answered auth_required is replaced on next use. */
	get authFailed(): boolean {
		return this.#authFailed;
	}
	/** True once {@link shutdown} was requested: its exit is intentional, not a failure. */
	get stopping(): boolean {
		return this.#stopping;
	}
	get lastUsedAt(): number {
		return this.#lastUsedAt;
	}
	get activeSessions(): number {
		return this.#listeners.size;
	}
	get pendingRequests(): number {
		return this.#peer?.pendingCount ?? 0;
	}
	get lastInboundAt(): number {
		return this.#peer?.lastInboundAt ?? 0;
	}
	get warnings(): readonly string[] {
		return this.#warnings;
	}
	stderrTail(lines = 30): string[] {
		return this.#stderr.slice(-lines);
	}
	touch(): void {
		this.#lastUsedAt = Date.now();
	}

	onExit(callback: (error: AgyError) => void): () => void {
		if (this.#exitError) {
			callback(this.#exitError);
			return () => {};
		}
		this.#exitCallbacks.add(callback);
		return () => this.#exitCallbacks.delete(callback);
	}

	async #start(): Promise<void> {
		const { launch } = this;
		const argv = launch.commandOverride ?? [launch.binary.realPath, ...buildAcpArgs(launch.config)];
		let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
		try {
			child = Bun.spawn(argv, {
				cwd: launch.cwd,
				env: buildChildEnv(launch.config),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
		} catch (error) {
			this.#state = "closed";
			throw new AgyError("runtime-unavailable", `Could not start ${argv[0]}: ${(error as Error).message}`, { cause: error });
		}
		this.#child = child;
		live.add(this);
		installExitHook();
		// Flags only: positional arguments may carry paths or test fixtures.
		launch.diagnostics.event("runtime_spawned", { pid: child.pid, flags: argv.slice(1).filter(a => a === "acp" || a.startsWith("-")), cwd: launch.cwd });

		const stdin = child.stdin;
		const peer = new JsonRpcPeer(
			child.stdout,
			{
				write: async chunk => {
					stdin.write(chunk);
					await stdin.flush();
				},
				close: async () => {
					await stdin.end();
				},
			},
			{
				onNotification: (method, params) => this.#onNotification(method, params),
				onRequest: (method, params, signal) => this.#onRequest(method, params, signal),
				onWarning: message => this.#warn(message),
			},
			{ label: this.key, maxFrameBytes: launch.config.maxFrameBytes, diagnostics: launch.diagnostics },
		);
		this.#peer = peer;
		peer.start();
		void this.#pumpStderr(child.stderr);

		void child.exited.then(code => {
			this.#exitCode = code;
			const signal = child.signalCode;
			const tail = this.#stderr.slice(-5).join("\n");
			const reason = this.#stopping
				? new AgyError("runtime-terminated", "Antigravity runtime was shut down")
				: new AgyError("runtime-terminated", `Antigravity runtime (pid ${child.pid}) exited${signal ? ` on ${signal}` : ` with code ${code}`}`, {
						code: code ?? undefined,
						detail: tail || undefined,
					});
			peer.close(reason);
			this.#markClosed(reason);
		});
		void peer.closed.then(async reason => {
			// shutdown() owns escalation (EOF grace, then SIGTERM, then SIGKILL).
			if (this.#state === "closed" || this.#stopping) return;
			// stdout EOF usually means the process is exiting: prefer the exit status as the reason.
			if (reason.kind === "runtime-terminated") await Promise.race([child.exited, Bun.sleep(1_000)]);
			if (this.state === "closed") return;
			// Protocol/transport failure with the process still running: stop it.
			this.#markClosed(reason);
			this.killNow();
		});

		const request: InitializeRequest = {
			protocolVersion: ACP_PROTOCOL_VERSION,
			// agy keeps its own file and terminal tools; the client exposes neither.
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: CLIENT_NAME, title: "Oh My Pi (Antigravity ACP extension)", version: launch.clientVersion },
		};
		try {
			const raw = await peer.request("initialize", request, { timeoutMs: launch.config.timeouts.startupMs });
			const init = parseInitialize(raw);
			if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
				throw new AgyError(
					"protocol",
					`Antigravity runtime negotiated ACP protocol version ${init.protocolVersion}; this extension speaks version ${ACP_PROTOCOL_VERSION}`,
				);
			}
			this.#init = init;
			this.#state = "ready";
			launch.diagnostics.event("runtime_ready", { key: this.key, agent: init.agentInfo ?? null, protocolVersion: init.protocolVersion });
		} catch (error) {
			const reason = asAgyError(error, "protocol");
			const startupError =
				reason.kind === "runtime-terminated" || reason.kind === "request-timeout"
					? new AgyError(reason.kind, `Antigravity runtime failed to initialize: ${reason.message}`, { detail: this.#stderr.slice(-5).join("\n") || reason.detail })
					: reason;
			peer.close(startupError);
			this.#markClosed(startupError);
			this.killNow();
			throw startupError;
		}
	}

	#markClosed(reason: AgyError): void {
		if (this.#state === "closed") return;
		this.#state = "closed";
		this.#exitError = reason;
		live.delete(this);
		for (const callback of this.#exitCallbacks) callback(reason);
		this.#exitCallbacks.clear();
		this.launch.diagnostics.event("runtime_closed", { key: this.key, kind: reason.kind, message: reason.message });
	}

	async #pumpStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
		const decoder = new TextDecoder();
		let carry = "";
		try {
			for await (const chunk of stream) {
				carry += decoder.decode(chunk, { stream: true });
				let newline = carry.indexOf("\n");
				while (newline !== -1) {
					this.#pushStderr(carry.slice(0, newline));
					carry = carry.slice(newline + 1);
					newline = carry.indexOf("\n");
				}
				if (carry.length > STDERR_MAX_LINE) {
					this.#pushStderr(carry);
					carry = "";
				}
			}
		} catch {
			// stderr closes with the process.
		}
		if (carry) this.#pushStderr(carry);
	}

	#pushStderr(line: string): void {
		const trimmed = line.length > STDERR_MAX_LINE ? `${line.slice(0, STDERR_MAX_LINE)}…` : line;
		this.#stderr.push(trimmed);
		if (this.#stderr.length > STDERR_MAX_LINES) this.#stderr.shift();
		this.launch.diagnostics.stderr(this.key, trimmed);
	}

	#warn(message: string): void {
		this.#warnings.push(`${new Date().toISOString()} ${message}`);
		if (this.#warnings.length > 50) this.#warnings.shift();
	}

	#onNotification(method: string, params: unknown): void {
		if (method !== "session/update") return; // other agent notifications carry nothing we act on
		const notification = parseSessionNotification(params);
		if (notification === "ignored") return;
		if (!notification) {
			this.#warn("Dropped a malformed session/update notification");
			return;
		}
		this.#listeners.get(notification.sessionId)?.onUpdate(notification.update);
	}

	async #onRequest(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
		if (method === "session/request_permission") {
			const request = parsePermissionRequest(params);
			if (!request) throw new InboundRequestError(RpcErrorCode.InvalidParams, "Malformed session/request_permission");
			const listener = this.#listeners.get(request.sessionId);
			// No attached turn (e.g. a stale session): never approve.
			if (!listener) return { outcome: { outcome: "cancelled" } } satisfies RequestPermissionResponse;
			return await listener.onPermission(request, signal);
		}
		// fs/* and terminal/* are not advertised; anything else is unknown to this client.
		throw new InboundRequestError(RpcErrorCode.MethodNotFound, `Method not supported by ${CLIENT_NAME}: ${method}`);
	}

	attach(sessionId: string, listener: SessionListener): () => void {
		// One consumer per Antigravity session: a second one would silently steal its events.
		if (this.#listeners.has(sessionId)) throw new AgyError("busy", `Antigravity session ${sessionId} is already attached`);
		this.#listeners.set(sessionId, listener);
		return () => {
			if (this.#listeners.get(sessionId) === listener) this.#listeners.delete(sessionId);
		};
	}

	#request(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
		const peer = this.#peer;
		if (!peer || this.#state === "closed") {
			return Promise.reject(this.#exitError ?? new AgyError("runtime-terminated", "Antigravity runtime is not running"));
		}
		this.touch();
		return peer
			.request(method, params, {
				timeoutMs: timeoutMs ?? this.launch.config.timeouts.requestMs,
				...(signal ? { signal } : {}),
			})
			.catch(async (error: unknown) => {
				// A closed stdout rejects first; report the process exit status when it follows promptly.
				if (error instanceof AgyError && error.kind === "runtime-terminated" && !this.#exitError && this.#child) {
					await Promise.race([this.#child.exited, Bun.sleep(1_000)]);
				}
				if (error instanceof AgyError && error.kind === "auth-required") {
					this.#authFailed = true;
					throw new AgyError("auth-required", `${error.message}. ${authHint(this.pid)}`, {
						...(error.code === undefined ? {} : { code: error.code }),
						...(error.detail === undefined ? {} : { detail: error.detail }),
						cause: error,
					});
				}
				throw error instanceof AgyError && error.kind === "runtime-terminated" ? (this.#exitError ?? error) : error;
			});
	}

	async newSession(cwd: string, setup: SessionSetup = {}): Promise<SessionSetupResponse & { sessionId: string }> {
		const created = parseSessionSetup(await this.#request("session/new", { cwd, ...this.#setupParams(setup) }));
		if (!created.sessionId) throw new AgyError("protocol", "session/new returned no sessionId");
		return { ...created, sessionId: created.sessionId };
	}

	async loadSession(sessionId: string, cwd: string, setup: SessionSetup = {}): Promise<SessionSetupResponse> {
		return parseSessionSetup(await this.#request("session/load", { sessionId, cwd, ...this.#setupParams(setup) }, Math.max(this.launch.config.timeouts.requestMs, 120_000)));
	}

	async resumeSession(sessionId: string, cwd: string, setup: SessionSetup = {}): Promise<SessionSetupResponse> {
		return parseSessionSetup(await this.#request("session/resume", { sessionId, cwd, ...this.#setupParams(setup) }));
	}

	/**
	 * A new conversation holding `sessionId`'s history through the turn that produced `messageId`
	 * (agy's per-turn fork: `_meta.jetbrains.air.fork.messageId`, agy ≥ 1.5.29).
	 */
	async forkSession(sessionId: string, cwd: string, messageId: string, setup: SessionSetup = {}): Promise<SessionSetupResponse & { sessionId: string }> {
		const forked = parseSessionSetup(
			await this.#request(
				"session/fork",
				{ sessionId, cwd, ...this.#setupParams(setup), _meta: { jetbrains: { air: { fork: { messageId } } } } },
				Math.max(this.launch.config.timeouts.requestMs, 120_000),
			),
		);
		if (!forked.sessionId) throw new AgyError("protocol", "session/fork returned no sessionId");
		return { ...forked, sessionId: forked.sessionId };
	}

	/** `additionalDirectories` only when the runtime advertises them (an unknown field may be rejected). */
	#setupParams(setup: SessionSetup): Record<string, unknown> {
		const params: Record<string, unknown> = { mcpServers: setup.mcpServers ?? [] };
		if (setup.additionalDirectories?.length && this.initialize.agentCapabilities?.sessionCapabilities?.additionalDirectories) {
			params.additionalDirectories = setup.additionalDirectories;
		}
		return params;
	}

	async listSessions(cwd?: string): Promise<ListSessionsResponse> {
		return parseListSessions(await this.#request("session/list", cwd ? { cwd } : {}));
	}

	async closeSession(sessionId: string): Promise<void> {
		await this.#request("session/close", { sessionId });
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfigOption[]> {
		const raw = await this.#request("session/set_config_option", { sessionId, configId, value });
		const options = isRecord(raw) ? parseConfigOptions(raw.configOptions) : undefined;
		if (!options) throw new AgyError("protocol", "session/set_config_option returned no configOptions");
		return options;
	}

	/** No timeout: the caller owns first-event/inactivity/turn timers. */
	async prompt(sessionId: string, prompt: ContentBlock[]): Promise<PromptResponse> {
		const raw = await this.#request("session/prompt", { sessionId, prompt }, 0);
		return parsePromptResponse(raw);
	}

	async cancel(sessionId: string): Promise<void> {
		const peer = this.#peer;
		if (!peer || this.#state === "closed") return;
		await peer.notify("session/cancel", { sessionId });
	}

	/** Graceful: close stdin (agy exits on EOF), then SIGTERM, then SIGKILL. */
	async shutdown(graceMs = 3_000): Promise<void> {
		const child = this.#child;
		this.#stopping = true;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		this.#peer?.close(new AgyError("runtime-terminated", "Antigravity runtime was shut down"));
		const exited = child.exited.then(() => true);
		if (await Promise.race([exited, Bun.sleep(graceMs).then(() => false)])) return;
		child.kill("SIGTERM");
		if (await Promise.race([exited, Bun.sleep(2_000).then(() => false)])) return;
		child.kill("SIGKILL");
		await exited;
	}

	killNow(): void {
		const child = this.#child;
		if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	}
}
