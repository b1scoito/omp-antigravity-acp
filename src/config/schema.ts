/**
 * Configuration: defaults, validation and the global/project merge.
 *
 * Global file:  ~/.omp/agent/antigravity-acp/config.json   (or $PI_CODING_AGENT_DIR/antigravity-acp/config.json)
 * Project file: <cwd>/.omp/antigravity-acp.json
 *
 * A project file comes from whatever repository is checked out, so it may only narrow behaviour:
 * it cannot choose the executable, add runtime arguments, skip permissions, or select an escalating
 * Antigravity mode. Those keys are honoured only in the global file.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ALL_CATEGORIES, type DiagnosticCategory } from "../diagnostics/redact.ts";
import { isRecord } from "../util/guards.ts";

/** `native`: OMP tool cards (calls marked as already executed by Antigravity). `hidden`: not shown. */
export type ToolRendering = "native" | "hidden";

export interface Timeouts {
	/** Spawn + initialize. */
	startupMs: number;
	/** Each non-prompt request (session/new, set_config_option, ...). */
	requestMs: number;
	/** First session/update after session/prompt. 0 = no limit. */
	firstEventMs: number;
	/** Silence between updates while the process is alive. 0 = no limit. */
	inactivityMs: number;
	/** Whole prompt turn. 0 = no limit. */
	turnMs: number;
	/** How long to wait for `stopReason: "cancelled"` after session/cancel. */
	cancelGraceMs: number;
	/** Silence after which the status line reports that the runtime is quiet (not dead). */
	quietNoticeMs: number;
	/**
	 * Silence while Antigravity waits on its own running work after which the reply ends and that work
	 * shows as OMP background jobs (the next reply continues the turn). 0 (default) = the reply stays
	 * open while Antigravity waits, like an OMP agent waiting on its jobs.
	 */
	backgroundAfterMs: number;
}

export interface AgyConfig {
	/** Absolute path to `agy`. Default: resolved from PATH. Global only. */
	agyPath: string | undefined;
	/** Extra `agy acp` arguments. Global only; permission/credential flags are rejected. */
	agyArgs: string[];
	/** Pass `--dangerously-skip-permissions`. Global only. Default false. */
	dangerouslySkipPermissions: boolean;
	/** Pass `--sandbox` (terminal restrictions). A project file may enable but not disable it. */
	sandbox: boolean;
	/** Set AGY_CLI_DISABLE_AUTO_UPDATE=1 so the runtime cannot replace itself mid-session. */
	disableAutoUpdate: boolean;
	/** Antigravity `mode` config value applied to new sessions (e.g. "default", "plan"). */
	mode: string | undefined;
	/** How Antigravity's own tool calls are shown in the OMP transcript. */
	toolRendering: ToolRendering;
	/** Resume/load the Antigravity conversation behind an OMP session after restarts. */
	restoreSessions: boolean;
	/** Discover models in the background at startup when none are cached or the installed agy version changed. */
	discoverOnStartup: boolean;
	/** Give Antigravity sessions the MCP servers of OMP's own MCP configuration. */
	forwardMcpServers: boolean;
	/** OMP tools a main Antigravity session may request through MCP. Global opt-in only. */
	ompTools: string[];
	timeouts: Timeouts;
	maxProcesses: number;
	idleShutdownMs: number;
	maxFrameBytes: number;
	/** Extra environment variable names never forwarded to the runtime. */
	envDeny: string[];
	diagnostics: { protocolLog: boolean; categories: DiagnosticCategory[] };
}

export const DEFAULT_CONFIG: AgyConfig = {
	agyPath: undefined,
	agyArgs: [],
	dangerouslySkipPermissions: false,
	sandbox: false,
	disableAutoUpdate: true,
	mode: undefined,
	toolRendering: "native",
	restoreSessions: true,
	discoverOnStartup: true,
	forwardMcpServers: true,
	ompTools: [],
	timeouts: {
		startupMs: 60_000,
		requestMs: 30_000,
		firstEventMs: 0,
		inactivityMs: 15 * 60_000,
		turnMs: 0,
		cancelGraceMs: 10_000,
		quietNoticeMs: 30_000,
		backgroundAfterMs: 0,
	},
	maxProcesses: 4,
	idleShutdownMs: 10 * 60_000,
	maxFrameBytes: 32 * 1024 * 1024,
	envDeny: [],
	diagnostics: { protocolLog: false, categories: ["protocol"] },
};

/** Antigravity modes a project file may select: neither approves anything automatically. */
const NON_ESCALATING_MODES = new Set(["default", "plan"]);

/** Flags `agyArgs` may not carry: each has a dedicated, explicit setting or must never be set. */
const FORBIDDEN_ARGS = [
	"--dangerously-skip-permissions",
	"--app-data-dir",
	"--app_data_dir",
	"--gemini-dir",
	"--gemini_dir",
	"--cloud_code_endpoint",
	"--use_stubby_auth",
	"--override_user_agent_name",
	"--login",
	"--worker",
	"--stdio",
];

export class ConfigError extends Error {}

/** Fallback when the host does not provide its agent directory (OMP passes `getAgentDir()`). */
export function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent");
}

/** Directory for this extension's state: cache, session map, logs (0700). */
export function stateDir(agentDir: string): string {
	return join(agentDir, "antigravity-acp");
}

export function globalConfigPath(agentDir: string): string {
	return join(stateDir(agentDir), "config.json");
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, ".omp", "antigravity-acp.json");
}

function readJson(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(raw)) throw new ConfigError(`${path}: expected a JSON object`);
	return raw;
}

function bool(source: Record<string, unknown>, key: string, path: string): boolean | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new ConfigError(`${path}: "${key}" must be a boolean`);
	return value;
}

function nonNegative(source: Record<string, unknown>, key: string, path: string): number | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new ConfigError(`${path}: "${key}" must be a non-negative number`);
	}
	return value;
}

function stringList(source: Record<string, unknown>, key: string, path: string): string[] | undefined {
	const value = source[key];
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
		throw new ConfigError(`${path}: "${key}" must be an array of strings`);
	}
	return value as string[];
}

/** true = global only; false = global or project. */
const KEY_SCOPE: Record<string, boolean> = {
	$schema: false,
	agyPath: true,
	agyArgs: true,
	dangerouslySkipPermissions: true,
	sandbox: false,
	disableAutoUpdate: true,
	mode: false,
	toolRendering: false,
	restoreSessions: false,
	discoverOnStartup: false,
	forwardMcpServers: false,
	ompTools: true,
	timeouts: false,
	maxProcesses: true,
	idleShutdownMs: false,
	maxFrameBytes: true,
	envDeny: true,
	diagnostics: true,
};

function applyLayer(base: AgyConfig, layer: Record<string, unknown>, path: string, scope: "global" | "project", globalPath: string): AgyConfig {
	for (const key of Object.keys(layer)) {
		const globalOnly = KEY_SCOPE[key];
		if (globalOnly === undefined) throw new ConfigError(`${path}: unknown key "${key}"`);
		if (scope === "project" && globalOnly) {
			throw new ConfigError(`${path}: "${key}" may only be set in the global config (${globalPath})`);
		}
	}
	const next: AgyConfig = { ...base, timeouts: { ...base.timeouts }, diagnostics: { ...base.diagnostics } };

	if (layer.agyPath !== undefined) {
		if (typeof layer.agyPath !== "string" || !isAbsolute(layer.agyPath)) {
			throw new ConfigError(`${path}: "agyPath" must be an absolute path`);
		}
		next.agyPath = layer.agyPath;
	}
	const args = stringList(layer, "agyArgs", path);
	if (args) {
		for (const arg of args) {
			const flag = arg.split("=", 1)[0] ?? arg;
			if (FORBIDDEN_ARGS.includes(flag)) {
				throw new ConfigError(`${path}: "agyArgs" may not contain ${flag}${flag === "--dangerously-skip-permissions" ? ' (use "dangerouslySkipPermissions")' : ""}`);
			}
		}
		next.agyArgs = args;
	}
	next.dangerouslySkipPermissions = bool(layer, "dangerouslySkipPermissions", path) ?? next.dangerouslySkipPermissions;
	const sandbox = bool(layer, "sandbox", path);
	if (sandbox !== undefined) {
		if (scope === "project" && !sandbox && next.sandbox) {
			throw new ConfigError(`${path}: a project config cannot disable "sandbox"`);
		}
		next.sandbox = sandbox;
	}
	next.disableAutoUpdate = bool(layer, "disableAutoUpdate", path) ?? next.disableAutoUpdate;
	if (layer.mode !== undefined) {
		if (typeof layer.mode !== "string" || layer.mode.length === 0) throw new ConfigError(`${path}: "mode" must be a string`);
		if (scope === "project" && !NON_ESCALATING_MODES.has(layer.mode)) {
			throw new ConfigError(`${path}: a project config may only set "mode" to ${[...NON_ESCALATING_MODES].join(" or ")}`);
		}
		next.mode = layer.mode;
	}
	if (layer.toolRendering !== undefined) {
		if (layer.toolRendering !== "native" && layer.toolRendering !== "hidden") {
			throw new ConfigError(`${path}: "toolRendering" must be "native" or "hidden"`);
		}
		next.toolRendering = layer.toolRendering;
	}
	next.restoreSessions = bool(layer, "restoreSessions", path) ?? next.restoreSessions;
	next.discoverOnStartup = bool(layer, "discoverOnStartup", path) ?? next.discoverOnStartup;
	const forward = bool(layer, "forwardMcpServers", path);
	if (forward !== undefined) {
		if (scope === "project" && forward && !next.forwardMcpServers) {
			throw new ConfigError(`${path}: a project config cannot enable "forwardMcpServers"`);
		}
		next.forwardMcpServers = forward;
	}
	const tools = stringList(layer, "ompTools", path);
	if (tools) {
		for (const name of tools) {
			if (!["todo", "task", "wait", "read", "write", "edit", "bash", "grep", "glob", "eval"].includes(name)) {
				throw new ConfigError(`${path}: unsupported OMP tool "${name}"`);
			}
		}
		next.ompTools = tools;
	}
	if (layer.timeouts !== undefined) {
		if (!isRecord(layer.timeouts)) throw new ConfigError(`${path}: "timeouts" must be an object`);
		for (const key of Object.keys(layer.timeouts)) {
			if (!(key in next.timeouts)) throw new ConfigError(`${path}: unknown timeout "${key}"`);
			const value = nonNegative(layer.timeouts, key, `${path} timeouts`);
			if (value !== undefined) next.timeouts[key as keyof Timeouts] = value;
		}
	}
	const maxProcesses = nonNegative(layer, "maxProcesses", path);
	if (maxProcesses !== undefined) {
		if (!Number.isInteger(maxProcesses) || maxProcesses < 1) throw new ConfigError(`${path}: "maxProcesses" must be an integer >= 1`);
		next.maxProcesses = maxProcesses;
	}
	next.idleShutdownMs = nonNegative(layer, "idleShutdownMs", path) ?? next.idleShutdownMs;
	const maxFrameBytes = nonNegative(layer, "maxFrameBytes", path);
	if (maxFrameBytes !== undefined) {
		if (maxFrameBytes < 64 * 1024) throw new ConfigError(`${path}: "maxFrameBytes" must be at least 65536`);
		next.maxFrameBytes = maxFrameBytes;
	}
	next.envDeny = stringList(layer, "envDeny", path) ?? next.envDeny;
	if (layer.diagnostics !== undefined) {
		if (!isRecord(layer.diagnostics)) throw new ConfigError(`${path}: "diagnostics" must be an object`);
		next.diagnostics.protocolLog = bool(layer.diagnostics, "protocolLog", `${path} diagnostics`) ?? next.diagnostics.protocolLog;
		const categories = stringList(layer.diagnostics, "categories", `${path} diagnostics`);
		if (categories) {
			for (const category of categories) {
				if (!ALL_CATEGORIES.includes(category as DiagnosticCategory)) {
					throw new ConfigError(`${path}: unknown diagnostics category "${category}" (${ALL_CATEGORIES.join(", ")})`);
				}
			}
			next.diagnostics.categories = categories as DiagnosticCategory[];
		}
	}
	return next;
}

export interface LoadedConfig {
	config: AgyConfig;
	sources: string[];
}

/** Merge defaults ← global file ← project file. Throws {@link ConfigError} with the offending path. */
export function loadConfig(paths: { global: string; project: string }): LoadedConfig {
	let config = DEFAULT_CONFIG;
	const sources: string[] = [];
	const global = readJson(paths.global);
	if (global) {
		config = applyLayer(config, global, paths.global, "global", paths.global);
		sources.push(paths.global);
	}
	const project = readJson(paths.project);
	if (project) {
		config = applyLayer(config, project, paths.project, "project", paths.global);
		sources.push(paths.project);
	}
	return { config, sources };
}

/** Process-level settings (executable, args, env) that key the runtime process; project layers cannot change them. */
export function processFingerprint(config: AgyConfig): string {
	return JSON.stringify([config.agyPath ?? "", config.agyArgs, config.dangerouslySkipPermissions, config.sandbox, config.disableAutoUpdate, config.envDeny]);
}
