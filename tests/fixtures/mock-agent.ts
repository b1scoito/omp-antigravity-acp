#!/usr/bin/env bun
/**
 * Deterministic mock ACP agent (stdio, NDJSON JSON-RPC 2.0) modelled on `agy acp` 1.5.29 behaviour
 * captured in docs/FINDINGS.md. Behaviour is driven by a JSON scenario (argv[2] or $MOCK_SCENARIO).
 *
 * Prompt scripts are matched by substring of the prompt text; each step is one of:
 *   { "update": <SessionUpdate> }              session/update notification
 *   { "sleep": ms }
 *   { "permission": { toolCall, options } }    request_permission; the outcome is echoed as text
 *   { "mcp": { name, arguments, id } }         announce and call a session's OMP MCP tool
 *   { "respond": { stopReason, usage? } }     answer the prompt
 *   { "error": { code, message } }            answer the prompt with an error
 *   { "exit": code }                           terminate the process
 *   { "raw": "text" }                          write raw bytes to stdout (malformed/partial frames)
 *   { "stderr": "text" }
 */

export {};

interface Scenario {
	protocolVersion?: number;
	families?: Array<{ value: string; name: string; levels?: string[] }>;
	legacy?: Array<{ modelId: string; name: string; family: string; level?: string }>;
	defaultModel?: string;
	defaultLevel?: string;
	modes?: string[];
	noConfigOptions?: boolean;
	/** Split every outbound frame into byte chunks of this size, written with a delay between them. */
	chunkBytes?: number;
	/** Answer requests in reverse arrival order when several arrive within 20ms. */
	reverseResponses?: boolean;
	/** Ignore session/cancel (never answers the prompt). */
	ignoreCancel?: boolean;
	/** set_config_option for this model id succeeds but reports another model. */
	misreport?: Record<string, string>;
	prompts?: Record<string, unknown[]>;
	sessions?: Array<{ sessionId: string; cwd: string; title?: string }>;
	/** session/new answers ACP auth_required (-32000), like agy without a readable login. */
	authRequired?: boolean;
	/** Write a non-JSON line on startup (agy prints one during OAuth). */
	noiseOnStart?: boolean;
	/** Record every inbound message into this file (JSONL). */
	recordPath?: string;
}

const scenario: Scenario = JSON.parse(process.argv[2] ?? process.env.MOCK_SCENARIO ?? "{}");
const families = scenario.families ?? [
	{ value: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
	{ value: "gemini-4-carbon", name: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
	{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", levels: [] },
];
const legacy =
	scenario.legacy ??
	families.flatMap(f =>
		(f.levels?.length ? f.levels : [undefined]).map(level => ({
			modelId: level ? `${f.value}-${level}` : f.value,
			name: level ? `${f.name} (${level})` : f.name,
			family: f.value,
			level,
		})),
	);
const modes = scenario.modes ?? ["default", "accept-edits", "auto", "plan"];

interface SessionState {
	bridge?: { url: string; headers: { name: string; value: string }[] };
	model: string;
	level: string | undefined;
	mode: string;
	prompting: { id: number | string; cancelled: boolean; superseded: boolean; resolve?: () => void } | undefined;
}
const sessions = new Map<string, SessionState>();
let sessionCounter = 0;
let outboundId = 0;
const pendingOut = new Map<number, (message: Record<string, unknown>) => void>();
const encoder = new TextEncoder();

let writeChain: Promise<void> = Promise.resolve();

/** Frames are written whole and in order, even when chunked with delays. */
function write(message: unknown): Promise<void> {
	const bytes = encoder.encode(`${JSON.stringify(message)}\n`);
	writeChain = writeChain.then(async () => {
		if (scenario.chunkBytes && scenario.chunkBytes > 0) {
			for (let i = 0; i < bytes.length; i += scenario.chunkBytes) {
				process.stdout.write(bytes.subarray(i, i + scenario.chunkBytes));
				await Bun.sleep(1);
			}
		} else {
			process.stdout.write(bytes);
		}
	});
	return writeChain;
}

function levelsOf(model: string): string[] {
	return families.find(f => f.value === model)?.levels ?? [];
}

function configOptions(state: SessionState): unknown[] {
	const options: unknown[] = [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: state.model, options: families.map(f => ({ value: f.value, name: f.name })) },
	];
	const levels = levelsOf(state.model);
	if (levels.length > 0) {
		options.push({
			id: "thought_level",
			name: "Thinking Level",
			category: "thought_level",
			type: "select",
			currentValue: state.level,
			options: levels.map(l => ({ value: l, name: l === "xhigh" ? "Extra" : l[0]?.toUpperCase() + l.slice(1) })),
		});
	}
	options.push({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode, options: modes.map(m => ({ value: m, name: m })) });
	return options;
}

function setup(sessionId: string, state: SessionState): Record<string, unknown> {
	const result: Record<string, unknown> = {
		sessionId,
		models: { availableModels: legacy.map(l => ({ modelId: l.modelId, name: l.name })), currentModelId: `${state.model}-${state.level}` },
		modes: { currentModeId: state.mode, availableModes: modes.map(m => ({ id: m, name: m })) },
		_meta: { antigravity: { tier: { name: "Mock Tier" } } },
	};
	if (!scenario.noConfigOptions) result.configOptions = configOptions(state);
	return result;
}

function newState(params: Record<string, unknown>): SessionState {
	const servers = params.mcpServers as Array<NonNullable<SessionState["bridge"]> & { name: string }> | undefined;
	const bridge = servers?.find(s => s.name === "omp_native");
	const model = scenario.defaultModel ?? families[0]?.value ?? "m";
	const levels = levelsOf(model);
	return { bridge, model, level: levels.length ? (scenario.defaultLevel ?? levels[levels.length - 1]) : undefined, mode: "default", prompting: undefined };
}

class RpcFailure extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

/** Notifications sent right after the response of the request being handled. */
const afterResponse: Array<() => Promise<void>> = [];

function notify(sessionId: string, update: unknown): Promise<void> {
	return write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function requestClient(method: string, params: unknown): Promise<Record<string, unknown>> {
	const id = `srv-${++outboundId}`;
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	pendingOut.set(outboundId, resolve);
	void write({ jsonrpc: "2.0", id, method, params });
	return promise;
}

async function runPrompt(id: number | string, sessionId: string, state: SessionState, text: string): Promise<void> {
	const script = Object.entries(scenario.prompts ?? {}).find(([trigger]) => text.includes(trigger))?.[1] ?? [
		{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK." }, messageId: "step-1" } },
		{ respond: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } },
	];
	const prompting = { id, cancelled: false, superseded: false, resolve: undefined as (() => void) | undefined };
	state.prompting = prompting;
	try {
		for (const raw of script) {
			const step = raw as Record<string, unknown>;
			if (prompting.cancelled || prompting.superseded) break;
			if ("update" in step) await notify(sessionId, step.update);
			else if ("mcp" in step) {
				const { id: toolCallId, name, arguments: args } = step.mcp as { id: string; name: string; arguments: object };
				const rawInput = { ServerName: "omp_native", ToolName: name, Arguments: args };
				const call = { toolCallId, name: "call_mcp_tool", rawInput, kind: "execute" };
				await notify(sessionId, { ...call, sessionUpdate: "tool_call", status: "in_progress" });
				const bridge = state.bridge;
				if (!bridge) throw new Error("No session MCP server");
				const response = await fetch(bridge.url, {
					method: "POST", headers: Object.fromEntries(bridge.headers.map(h => [h.name, h.value])),
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "antigravity.google/conversation_id": sessionId } } }),
				});
				const { result } = await response.json() as { result: { content: { text: string }[]; isError: boolean } };
				await notify(sessionId, { ...call, sessionUpdate: "tool_call_update", status: result.isError ? "failed" : "completed" });
				await notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${result.isError ? "error" : "ok"}: ${result.content.map(p => p.text).join(" ")}` } });
			} else if ("waitForCancel" in step) {
				const { promise, resolve } = Promise.withResolvers<void>();
				prompting.resolve = resolve;
				await promise;
			} else if ("sleep" in step) {
				const { promise, resolve } = Promise.withResolvers<void>();
				prompting.resolve = resolve;
				const timer = setTimeout(resolve, Number(step.sleep));
				await promise;
				clearTimeout(timer);
			} else if ("permission" in step) {
				const response = await requestClient("session/request_permission", { sessionId, ...(step.permission as object) });
				const result = response.result as { outcome?: { outcome?: string; optionId?: string } } | undefined;
				const label = result?.outcome?.outcome === "selected" ? `selected:${result.outcome.optionId}` : (result?.outcome?.outcome ?? "error");
				await notify(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `[permission ${label}]` }, messageId: "perm" });
			} else if ("respond" in step) {
				await write({ jsonrpc: "2.0", id, result: step.respond });
				return;
			} else if ("error" in step) {
				await write({ jsonrpc: "2.0", id, error: step.error });
				return;
			} else if ("exit" in step) {
				process.exit(Number(step.exit));
			} else if ("raw" in step) {
				process.stdout.write(String(step.raw));
			} else if ("stderr" in step) {
				process.stderr.write(`${String(step.stderr)}\n`);
			}
		}
		if (prompting.cancelled && !prompting.superseded) await write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
	} finally {
		if (state.prompting === prompting) state.prompting = undefined;
	}
}

async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
	switch (method) {
		case "initialize":
			return {
				protocolVersion: scenario.protocolVersion ?? 1,
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true, audio: false, embeddedContext: true },
					sessionCapabilities: { resume: {}, close: {}, list: {}, load: {}, fork: {}, additionalDirectories: {} },
					mcpCapabilities: { http: true },
					_meta: { antigravity: { tier: true } },
				},
				agentInfo: { name: "Mock ACP Server", version: "9.9.9" },
				authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
			};
		case "session/new": {
			if (scenario.authRequired) throw new RpcFailure(-32000, "Authentication required");
			const sessionId = `mock-${++sessionCounter}`;
			const state = newState(params);
			sessions.set(sessionId, state);
			// Like agy: the context usage follows the session/new response (never a later prompt's).
			afterResponse.push(() => notify(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1048576 }));
			return setup(sessionId, state);
		}
		case "session/resume":
		case "session/load": {
			const sessionId = String(params.sessionId);
			const known = (scenario.sessions ?? []).some(s => s.sessionId === sessionId) || sessions.has(sessionId) || sessionId.startsWith("mock-");
			if (!known) throw new RpcFailure(-32002, `Resource not found: ${sessionId}`);
			const state = newState(params); // like agy 1.5.29: model/level are not restored
			sessions.set(sessionId, state);
			if (method === "session/load") await notify(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier" } });
			return setup(sessionId, state);
		}
		case "session/fork": {
			// Like agy 1.5.29: branches after the turn holding `_meta.jetbrains.air.fork.messageId`.
			const meta = params._meta as { jetbrains?: { air?: { fork?: { messageId?: unknown } } } } | undefined;
			if (typeof meta?.jetbrains?.air?.fork?.messageId !== "string") throw new RpcFailure(-32602, "fork needs a messageId");
			const source = String(params.sessionId);
			if (!sessions.has(source) && !source.startsWith("mock-")) throw new RpcFailure(-32002, `Resource not found: ${source}`);
			const sessionId = `mock-${++sessionCounter}`;
			const state = newState(params);
			sessions.set(sessionId, state);
			return setup(sessionId, state);
		}
		case "session/list":
			// Like agy 1.5.29: the cwd filter is ignored.
			return { sessions: scenario.sessions ?? [] };
		case "session/close":
			sessions.delete(String(params.sessionId));
			return {};
		case "session/set_config_option": {
			const state = sessions.get(String(params.sessionId));
			if (!state) throw new RpcFailure(-32002, "Unknown session");
			const value = String(params.value);
			if (params.configId === "model") {
				const family = families.find(f => f.value === value);
				const variant = legacy.find(l => l.modelId === value);
				if (family) {
					state.model = scenario.misreport?.[value] ?? value;
					const levels = levelsOf(state.model);
					if (state.level === undefined || !levels.includes(state.level)) state.level = levels.length ? levels[Math.floor(levels.length / 2)] : undefined;
				} else if (variant) {
					state.model = variant.family;
					state.level = variant.level;
				} else throw new RpcFailure(-32602, `Unknown model ID: ${value}`);
			} else if (params.configId === "thought_level") {
				if (!levelsOf(state.model).includes(value)) throw new RpcFailure(-32602, `Thinking level "${value}" is not offered for model "${state.model}"`);
				state.level = value;
			} else if (params.configId === "mode") {
				if (!modes.includes(value)) throw new RpcFailure(-32602, `Unknown mode: ${value}`);
				state.mode = value;
			} else throw new RpcFailure(-32602, `Unknown config option: ${String(params.configId)}`);
			const sessionId = String(params.sessionId);
			setTimeout(() => void notify(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(state) }), 1);
			return { configOptions: configOptions(state) };
		}
		default:
			throw new RpcFailure(-32601, `Method not found: ${method}`);
	}
}

const queued: Array<() => Promise<void>> = [];
let flushTimer: Timer | undefined;

function schedule(job: () => Promise<void>): void {
	if (!scenario.reverseResponses) {
		void job();
		return;
	}
	queued.push(job);
	clearTimeout(flushTimer);
	flushTimer = setTimeout(() => {
		const jobs = queued.splice(0).reverse();
		void (async () => {
			for (const run of jobs) await run();
		})();
	}, 20);
}

async function onMessage(message: Record<string, unknown>): Promise<void> {
	if (scenario.recordPath) {
		const { appendFileSync } = await import("node:fs");
		appendFileSync(scenario.recordPath, `${JSON.stringify(message)}\n`);
	}
	const method = typeof message.method === "string" ? message.method : undefined;
	const id = message.id as number | string | undefined;
	const params = (message.params ?? {}) as Record<string, unknown>;
	if (method === undefined && typeof id === "string" && id.startsWith("srv-")) {
		pendingOut.get(Number(id.slice(4)))?.(message);
		pendingOut.delete(Number(id.slice(4)));
		return;
	}
	if (method === "session/cancel") {
		const state = sessions.get(String(params.sessionId));
		if (state?.prompting && !scenario.ignoreCancel) {
			state.prompting.cancelled = true;
			state.prompting.resolve?.();
		}
		return;
	}
	if (method === "session/prompt" && id !== undefined) {
		const sessionId = String(params.sessionId);
		const state = sessions.get(sessionId);
		if (!state) {
			await write({ jsonrpc: "2.0", id, error: { code: -32002, message: "Unknown session" } });
			return;
		}
		const text = ((params.prompt as Array<{ type: string; text?: string }>) ?? []).map(b => b.text ?? "").join("\n");
		if (state.prompting) {
			// Native steering: the superseded prompt ends at once; the new prompt continues the turn.
			const previous = state.prompting;
			state.prompting = undefined;
			previous.superseded = true;
			previous.resolve?.();
			await write({ jsonrpc: "2.0", id: previous.id, result: { stopReason: "end_turn" } });
		}
		void runPrompt(id, sessionId, state, text);
		return;
	}
	if (method !== undefined && id !== undefined) {
		schedule(async () => {
			try {
				await write({ jsonrpc: "2.0", id, result: await handle(method, params) });
				for (const send of afterResponse.splice(0)) await send();
			} catch (error) {
				const code = error instanceof RpcFailure ? error.code : -32603;
				await write({ jsonrpc: "2.0", id, error: { code, message: (error as Error).message } });
			}
		});
	}
}

if (scenario.noiseOnStart) process.stdout.write("Opening in existing browser session.\n");

const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\n");
	while (newline !== -1) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line) void onMessage(JSON.parse(line));
		newline = buffer.indexOf("\n");
	}
}
process.exit(0);
