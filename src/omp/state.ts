import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgyErrorRecord } from "../acp/errors.ts";
import type { LoadedConfig } from "../config/schema.ts";
import type { DiagnosticSink } from "../diagnostics/logger.ts";
import type { RosterStore } from "../models/store.ts";
import type { CliModel } from "../runtime/binary.ts";
import type { SessionManager } from "../sessions/manager.ts";

/** Process-wide extension state shared by every OMP session the factory is bound to. */
export interface ExtensionState {
	readonly pluginVersion: string;
	readonly ompVersion: string;
	readonly manager: SessionManager;
	readonly roster: RosterStore;
	readonly diagnostics: DiagnosticSink;
	readonly protocolLogPath: string | undefined;
	/** Extension state directory (roster, session heads, reports). */
	readonly stateDir: string;
	lastError: AgyErrorRecord | undefined;
	/** Latest UI context per OMP session id. */
	readonly contexts: Map<string, ExtensionContext>;
	/**
	 * The id OMP requests replies under, per session. It differs from the transcript's id after OMP
	 * moves a session to a new file (it is open in another OMP process) and after `/fresh`.
	 */
	readonly requestIds: WeakMap<object, string>;
	/** The extension API bound to each OMP session (session naming). */
	readonly apis: Map<string, ExtensionAPI>;
	/** Session names this extension set from Antigravity's titles (a name the user chose is kept). */
	readonly titles: Map<string, string>;
	/** Antigravity's mode before OMP's plan mode switched it to plan, restored when plan mode ends. */
	readonly modeBeforePlan: Map<string, string>;
	cliModels: { at: string; models: CliModel[]; error?: string } | undefined;
	/** Background discovery started at OMP startup (once per process). */
	startupDiscovery: Promise<void> | undefined;
	/** OMP MCP servers given to the latest Antigravity session, and those that could not be. */
	mcp: { cwd: string; forwarded: string[]; skipped: Array<{ name: string; reason: string }> } | undefined;
	loadConfig(cwd: string): LoadedConfig;
}

/** The id everything about `ctx`'s session is kept under: the one OMP requests its replies with. */
export function sessionIdOf(state: ExtensionState, ctx: ExtensionContext): string | undefined {
	try {
		return state.requestIds.get(ctx.sessionManager) ?? ctx.sessionManager.getSessionId();
	} catch {
		return undefined;
	}
}

/**
 * The context of the session OMP requests a reply for as `id`, remembering that id for the session.
 * An id no session is known by belongs to the main session whose id changed; a child's is never guessed.
 */
export function bindRequest(state: ExtensionState, id: string, child: boolean): ExtensionContext | undefined {
	let ctx = state.contexts.get(id);
	if (!ctx && !child) {
		const mains = new Map<object, ExtensionContext>();
		for (const known of state.contexts.values()) if (known.agent?.kind === "main") mains.set(known.sessionManager, known);
		const candidates = [...mains.values()];
		ctx = candidates.find(known => known.sessionManager.getHeader()?.continuationOf === id) ?? (candidates.length === 1 ? candidates[0] : undefined);
	}
	if (!ctx) return undefined;
	const from = sessionIdOf(state, ctx);
	state.requestIds.set(ctx.sessionManager, id);
	state.contexts.set(id, ctx);
	if (from && from !== id) {
		for (const map of [state.apis, state.titles, state.modeBeforePlan] as Array<Map<string, unknown>>) {
			if (map.has(from) && !map.has(id)) map.set(id, map.get(from));
		}
		state.manager.carryMode(from, id);
	}
	return ctx;
}
