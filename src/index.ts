/**
 * omp-antigravity-acp — Oh My Pi extension running the official Antigravity CLI (`agy acp`) as the
 * agent runtime over the Agent Client Protocol.
 *
 * Integration points (OMP 19.5.x):
 *  - provider `agy` (command-backed `streamSimple`): Antigravity models in `/model`; the main
 *    session's turns run on Antigravity;
 *  - `/antigravity …` commands; `/antigravity delegate` runs Antigravity as an external agent in the
 *    Agent Hub via `ctx.startAgent`;
 *  - Session-only automatic compaction policy: Antigravity manages its own context;
 *    `/antigravity compact` runs its native /compact.
 */

import * as PiAi from "@oh-my-pi/pi-ai";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { syncCompaction } from "./omp/compaction.ts";
import { defaultAgentDir, globalConfigPath, loadConfig, projectConfigPath, stateDir } from "./config/schema.ts";
import { type DiagnosticSink, JsonlDiagnosticSink, NULL_SINK } from "./diagnostics/logger.ts";
import { RosterStore } from "./models/store.ts";
import { registerCommands } from "./omp/commands.ts";
import { PROVIDER_ID } from "./omp/ids.ts";
import { INTERRUPTED_TURN } from "./omp/input.ts";
import { ompMcpServers } from "./omp/mcp.ts";
import { syncSessionInfo } from "./omp/session-info.ts";
import { WorkerMonitors } from "./omp/workers.ts";
import { todoState } from "./omp/todos.ts";
import { agyUsageProvider } from "./omp/usage.ts";
import { applyProviderIcon } from "./omp/icon.ts";
import { agyLogin } from "./omp/login.ts";
import { cancelPendingTool, providerConfig, providerModels, type ProviderDeps, steerReply } from "./omp/provider.ts";
import { buildChildEnv } from "./runtime/process.ts";
import { probeAgyVersion, resolveAgyBinary, runAgyCommand } from "./runtime/binary.ts";
import { asAgyError } from "./acp/errors.ts";
import { bindRequest, type ExtensionState, sessionIdOf } from "./omp/state.ts";
import { SessionManager } from "./sessions/manager.ts";
import { PLUGIN_VERSION } from "./version.ts";
import { join } from "node:path";

/**
 * pi-ai's root module exports the AssistantMessageEventStream class, but its .d.ts also re-exports
 * the same name type-only (from types.ts), which hides the value from TypeScript. The runtime export
 * is the class OMP's own providers use.
 */
const EventStreamClass = (PiAi as unknown as { AssistantMessageEventStream: new () => AssistantMessageEventStream }).AssistantMessageEventStream;

// Per version: OMP can load an updated plugin into a process that still runs the old one.
const STATE_KEY = Symbol.for(`omp-antigravity-acp/state/${PLUGIN_VERSION}`);

function createState(pi: ExtensionAPI): ExtensionState {
	const agentDir = typeof pi.pi?.getAgentDir === "function" ? pi.pi.getAgentDir() : defaultAgentDir();
	const directory = stateDir(agentDir);
	const configFor = (cwd: string) => loadConfig({ global: globalConfigPath(agentDir), project: projectConfigPath(cwd) });
	let diagnostics: DiagnosticSink = NULL_SINK;
	let protocolLogPath: string | undefined;
	try {
		const { config } = configFor(process.cwd());
		if (config.diagnostics.protocolLog) {
			const sink = new JsonlDiagnosticSink(join(directory, "logs"), config.diagnostics.categories);
			diagnostics = sink;
			protocolLogPath = sink.path;
		}
	} catch {
		// An invalid config is reported on first use (and by /antigravity doctor), not at OMP startup.
	}
	const roster = new RosterStore(directory);
	const state: ExtensionState = {
		pluginVersion: PLUGIN_VERSION,
		ompVersion: typeof pi.pi?.VERSION === "string" ? pi.pi.VERSION : "unknown",
		roster,
		diagnostics,
		protocolLogPath,
		stateDir: directory,
		lastError: undefined,
		contexts: new Map(),
		requestIds: new WeakMap(),
		cliModels: undefined,
		startupDiscovery: undefined,
		mcp: undefined,
		apis: new Map(),
		titles: new Map(),
		modeBeforePlan: new Map(),
		loadConfig: configFor,
		manager: new SessionManager({
			clientVersion: PLUGIN_VERSION,
			diagnostics,
			stateDir: directory,
			roster,
			recordError: error => {
				state.lastError = error;
			},
			onSessionInfo: session => syncSessionInfo(state, session),
			observeWorkers: session => {
				const ctx = state.contexts.get(session.ompSessionId);
				if (!ctx || ctx.agent?.kind === "sub" || session.runtime.launch.config.toolRendering !== "native") return undefined;
				return new WorkerMonitors(ctx, session.agySessionId, undefined, roster.roster);
			},
			mcpServers: async (cwd, config, runtime) => {
				if (!config.forwardMcpServers) return [];
				const { servers, skipped } = await ompMcpServers({ cwd, agentDir, http: runtime.initialize.agentCapabilities?.mcpCapabilities?.http === true });
				state.mcp = { cwd, forwarded: servers.map(server => server.name), skipped };
				if (skipped.length) diagnostics.event("mcp_servers_skipped", { cwd, skipped });
				return servers;
			},
		}),
	};
	return state;
}

function sharedState(pi: ExtensionAPI): ExtensionState {
	// One runtime pool per OMP process: the factory is re-bound to every subagent session.
	const holder = globalThis as unknown as Record<symbol, ExtensionState | undefined>;
	holder[STATE_KEY] ??= createState(pi);
	return holder[STATE_KEY];
}

export default function antigravityAcp(pi: ExtensionAPI): void {
	const state = sharedState(pi);

	const deps: ProviderDeps = {
		manager: state.manager,
		roster: state.roster,
		loadConfig: cwd => state.loadConfig(cwd).config,
		contextFor: sessionId => (sessionId ? state.contexts.get(sessionId) : undefined),
		bindRequest: (sessionId, child) => bindRequest(state, sessionId, child),
		recordInterruption: (id, checkpoint) => state.apis.get(id)?.appendEntry(INTERRUPTED_TURN, checkpoint),
		createStream: () => new EventStreamClass(),
		imagesSupported: () => state.roster.roster?.images === true,
		// OMP's own marker for tool calls a provider already executed (used by its Cursor provider);
		// its agent loop never runs a call carrying it.
		executedMarker: typeof kCursorExecResolved === "symbol" ? kCursorExecResolved : undefined,
		login: async callbacks => {
			const cwd = process.cwd();
			const { config } = state.loadConfig(cwd);
			const marker = await agyLogin(callbacks, resolveAgyBinary(config.agyPath).realPath, buildChildEnv(config));
			// A runtime that failed sign-in is replaced on next use; the models of the account are rediscovered.
			void state.manager.refreshRoster(cwd, config).catch(() => {});
			return marker;
		},
		usage: agyUsageProvider(async (args, timeoutMs) => {
			const { config } = state.loadConfig(process.cwd());
			const result = await runAgyCommand(resolveAgyBinary(config.agyPath).realPath, args, buildChildEnv(config), timeoutMs);
			return result.exitCode === 0 ? result.stdout : undefined;
		}),
	};

	const register = () => {
		// OMP's catalog prices the same Antigravity models (its `antigravity-cli` rows) at their API list prices.
		const listPrice = (id: string) => getBundledModel("antigravity-cli", id)?.cost;
		pi.registerProvider(PROVIDER_ID, providerConfig(deps, providerModels(state.roster.roster, state.roster.roster?.images === true, listPrice)));
	};
	register();
	const unsubscribe = state.roster.onChange((_roster, reason) => {
		try {
			register();
		} catch (error) {
			state.lastError = { kind: "protocol", message: `Re-registering models after ${reason} failed: ${(error as Error).message}`, at: new Date().toISOString() };
		}
	});

	registerCommands(pi, state);

	const track = (ctx: ExtensionContext) => {
		// OMP binds the session's settings for the duration of an extension handler.
		// before_agent_start precedes preflight; turn_start covers in-loop model changes.
		const scope = findScopedSettings(ctx.cwd);
		if (scope) syncCompaction(scope, ctx.model?.provider === PROVIDER_ID);
		const id = sessionIdOf(state, ctx);
		if (!id) return;
		state.contexts.set(id, ctx);
		state.apis.set(id, pi);
	};

	pi.on("session_start", (_event, ctx) => {
		track(ctx);
		if (ctx.agent?.kind === "sub") return;
		applyProviderIcon(ctx, state.stateDir);
		try {
			if (todoState(ctx.sessionManager.getBranch()).restorable) {
				ctx.ui.notify("Run /antigravity todos to restore the original OMP list without Antigravity's short plan.", "warning");
			}
		} catch {
			// The notice is a convenience; the command works without it.
		}
		if (state.startupDiscovery) return;
		let config;
		try {
			config = state.loadConfig(ctx.cwd).config;
		} catch {
			return; // reported on use
		}
		if (!config.discoverOnStartup) return;
		// Not awaited: OMP bounds extension handlers. Rediscover when nothing is cached or the
		// installed CLI is not the version the cached roster came from (models may have changed).
		state.startupDiscovery = (async () => {
			const cached = state.roster.roster;
			if (cached?.agentVersion) {
				const installed = await probeAgyVersion(resolveAgyBinary(config.agyPath).realPath, buildChildEnv(config));
				if (installed === cached.agentVersion) return;
			}
			await state.manager.refreshRoster(ctx.cwd, config);
		})().catch(() => {
			// Recorded as the last error by the manager; a turn or /antigravity doctor reports it.
		});
	});
	// Another transcript: OMP requests replies under its own id again.
	const retrack = (ctx: ExtensionContext) => {
		state.requestIds.delete(ctx.sessionManager);
		track(ctx);
	};
	pi.on("session_switch", (_event, ctx) => retrack(ctx));
	pi.on("session_branch", (_event, ctx) => retrack(ctx));
	pi.on("before_agent_start", (_event, ctx) => {
		track(ctx);
		const id = sessionIdOf(state, ctx);
		const workers = id && state.manager.session(id)?.workers;
		if (workers && workers.count && ctx.model?.provider !== PROVIDER_ID) {
			ctx.ui.notify(`${workers.count} Antigravity worker(s) may still be active. Check /antigravity status before dispatching replacements.`, "warning");
		}
	});
	pi.on("turn_start", (_event, ctx) => {
		track(ctx);
	});

	// A message typed while an Antigravity reply streams goes into the running turn at once (native
	// steering) instead of waiting for the turn to end; OMP still records it as the user's message.
	pi.on("input", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID || event.images?.length) return undefined;
		const text = event.text.trim();
		const id = sessionIdOf(state, ctx);
		if (!id || !text) return undefined;
		// OMP's /compact on an Antigravity model runs Antigravity's own /compact (it owns the context).
		if (text === "/compact" || text.startsWith("/compact ")) {
			track(ctx);
			void pi.sendUserMessage(text);
			return { handled: true };
		}
		if (text.startsWith("/") || text.startsWith("!")) return undefined;
		steerReply(state.manager, id, [{ type: "text", text }]);
		return undefined;
	});

	// OMP's plan mode on an Antigravity model is Antigravity's plan mode; leaving it restores the previous mode.
	pi.on("mode_changed", (event, ctx) => {
		if (ctx.model?.provider !== PROVIDER_ID) return;
		const id = sessionIdOf(state, ctx);
		const was = event.previous.plan.status === "active";
		const now = event.state.plan.status === "active";
		if (!id || was === now) return;
		track(ctx);
		void (async () => {
			const { config } = state.loadConfig(ctx.cwd);
			const current = state.manager.session(id)?.state.mode;
			if (now) {
				if (current && current !== "plan") state.modeBeforePlan.set(id, current);
				await state.manager.setModeOverride(id, "plan");
			} else {
				await state.manager.setModeOverride(id, state.modeBeforePlan.get(id) ?? config.mode ?? "default");
				state.modeBeforePlan.delete(id);
			}
		})().catch((error: unknown) => {
			state.lastError = asAgyError(error).toRecord();
			ctx.ui.notify(`Antigravity plan mode: ${asAgyError(error).message}`, "warning");
		});
	});

	pi.on("agent_end", (_event, ctx) => {
		const id = sessionIdOf(state, ctx);
		if (id) cancelPendingTool(state.manager, id);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const scope = findScopedSettings(ctx.cwd);
		if (scope) syncCompaction(scope, undefined);
		const id = sessionIdOf(state, ctx);
		if (id) {
			cancelPendingTool(state.manager, id);
			state.manager.release(id);
			for (const [key, known] of state.contexts) if (known.sessionManager === ctx.sessionManager) state.contexts.delete(key);
			state.apis.delete(id);
			state.titles.delete(id);
			state.modeBeforePlan.delete(id);
		}
		// A subagent binding's listener would otherwise outlive it; the main binding lives for the process.
		if (ctx.agent?.kind === "sub") unsubscribe();
		// The main session ending stops every runtime (they exit on stdin EOF); the pool restarts lazily.
		else await state.manager.shutdownAll();
	});
}
