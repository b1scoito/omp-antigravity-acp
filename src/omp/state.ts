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

export function sessionIdOf(ctx: ExtensionContext): string | undefined {
	try {
		return ctx.sessionManager.getSessionId();
	} catch {
		return undefined;
	}
}
