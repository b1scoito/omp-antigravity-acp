/**
 * The MCP servers OMP is configured with (its own `mcp.json` files), as ACP `mcpServers` for
 * Antigravity sessions. Same files, precedence, enable/disable lists and secret resolution as OMP.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { McpServer } from "../acp/types.ts";
import { isRecord } from "../util/guards.ts";

export interface McpForwarding {
	servers: McpServer[];
	/** Servers (or config files) not forwarded, with a short user-facing reason. */
	skipped: Array<{ name: string; reason: string }>;
}

export interface McpSourceOptions {
	cwd: string;
	/** OMP agent dir of the active profile (e.g. ~/.omp/agent). */
	agentDir: string;
	/** Whether the runtime accepts http servers (agentCapabilities.mcpCapabilities.http). */
	http: boolean;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	/** Runs a `!command` value in `cwd` via the platform shell, 10 s timeout; trimmed stdout or undefined on failure/timeout/blank. */
	runCommand?: (command: string, cwd: string) => Promise<string | undefined>;
}

const COMMAND_TIMEOUT_MS = 10_000;

/** Default `!command` runner: platform shell, 10 s timeout, trimmed stdout; never surfaces output on failure. */
async function runShellCommand(command: string, cwd: string): Promise<string | undefined> {
	const shell = process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];
	try {
		const child = Bun.spawn(shell, { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
		try {
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			if (code !== 0) return undefined;
			const trimmed = stdout.trim();
			return trimmed === "" ? undefined : trimmed;
		} finally {
			clearTimeout(timer);
		}
	} catch {
		return undefined;
	}
}

type ConfigFile = { servers: Record<string, unknown>; enabled: string[]; disabled: string[] } | "missing" | "invalid";

async function readConfig(path: string): Promise<ConfigFile> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return "missing";
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "invalid";
	}
	if (!isRecord(parsed)) return "invalid";
	const servers = parsed.mcpServers ?? {};
	if (!isRecord(servers)) return "invalid";
	return { servers, enabled: stringArray(parsed.enabledServers), disabled: stringArray(parsed.disabledServers) };
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

function expand(value: unknown, env: Record<string, string | undefined>): unknown {
	if (typeof value === "string") {
		return value.replace(PLACEHOLDER, (whole: string, name: string, fallback: string | undefined) => {
			const resolved = env[name];
			if (resolved !== undefined && (fallback === undefined || resolved !== "")) return resolved;
			return fallback ?? whole;
		});
	}
	if (Array.isArray(value)) return value.map((item) => expand(item, env));
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = expand(item, env);
		return out;
	}
	return value;
}

type Resolve = (entries: unknown) => Promise<Array<{ name: string; value: string }>>;

export async function ompMcpServers(options: McpSourceOptions): Promise<McpForwarding> {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	const runCommand = options.runCommand ?? runShellCommand;
	const { cwd, agentDir } = options;
	const userFiles = [join(agentDir, "mcp.json"), join(agentDir, ".mcp.json")];
	const paths = [
		join(cwd, ".omp", "mcp.json"),
		join(cwd, ".omp", ".mcp.json"),
		...userFiles,
		join(cwd, "mcp.json"),
		join(cwd, ".mcp.json"),
	];
	const configs = await Promise.all(paths.map(readConfig));

	const skipped: McpForwarding["skipped"] = [];
	const enabled: Record<string, true> = {};
	const disabled: Record<string, true> = {};
	const definitions = new Map<string, unknown>();
	configs.forEach((config, index) => {
		const path = paths[index] ?? "";
		if (config === "missing") return;
		if (config === "invalid") {
			skipped.push({ name: path, reason: "invalid MCP config file" });
			return;
		}
		if (userFiles.includes(path)) {
			for (const name of config.enabled) enabled[name] = true;
			for (const name of config.disabled) disabled[name] = true;
		}
		for (const [name, definition] of Object.entries(config.servers)) {
			if (!definitions.has(name)) definitions.set(name, definition);
		}
	});

	const resolveValue = async (raw: string): Promise<string | undefined> => {
		if (raw.startsWith("!")) return runCommand(raw.slice(1), cwd);
		const fromEnv = env[raw];
		return fromEnv !== undefined && fromEnv !== "" ? fromEnv : raw;
	};
	const resolveEntries: Resolve = async (entries) => {
		if (!isRecord(entries)) return [];
		const pairs = Object.entries(entries).filter((pair): pair is [string, string] => typeof pair[1] === "string");
		const values = await Promise.all(pairs.map(([, raw]) => resolveValue(raw)));
		const out: Array<{ name: string; value: string }> = [];
		pairs.forEach(([name], index) => {
			const value = values[index];
			if (value !== undefined) out.push({ name, value });
		});
		return out;
	};

	const pending: Array<Promise<McpServer | undefined>> = [];
	for (const [name, rawDefinition] of definitions) {
		if (disabled[name] || !isRecord(rawDefinition)) {
			if (!disabled[name]) skipped.push({ name, reason: "invalid server config" });
			continue;
		}
		if (rawDefinition.enabled === false && !enabled[name]) continue;
		if (Array.isArray(rawDefinition.platforms) && !stringArray(rawDefinition.platforms).includes(platform)) continue;
		const skip = (reason: string): void => {
			skipped.push({ name, reason });
		};
		const definition: Record<string, unknown> = { ...rawDefinition };
		for (const field of ["command", "args", "env", "cwd", "url", "headers"]) {
			if (field in definition) definition[field] = expand(definition[field], env);
		}
		const { command, url } = definition;
		const hasCommand = command !== undefined;
		const hasUrl = url !== undefined;
		if (hasCommand && hasUrl) {
			skip("both command and url are set");
			continue;
		}
		const type = typeof definition.type === "string" ? definition.type : hasUrl ? "http" : hasCommand ? "stdio" : undefined;
		if (type === "sse") {
			skip("Antigravity accepts only stdio and http MCP servers");
			continue;
		}
		if (isRecord(definition.auth) || isRecord(definition.oauth)) {
			skip("uses OMP-managed sign-in; its credentials stay in OMP");
			continue;
		}
		if (type === "stdio") {
			if (typeof command !== "string" || command === "") {
				skip("invalid server config");
				continue;
			}
			if (definition.cwd !== undefined) {
				skip("sets cwd, which ACP cannot pass to Antigravity");
				continue;
			}
			const args = Array.isArray(definition.args) ? definition.args.map(String) : [];
			pending.push(resolveEntries(definition.env).then((envEntries) => ({ name, command, args, env: envEntries })));
		} else if (type === "http") {
			if (typeof url !== "string" || url === "") {
				skip("invalid server config");
				continue;
			}
			if (!options.http) {
				skip("this Antigravity runtime does not accept http MCP servers");
				continue;
			}
			pending.push(
				resolveEntries(definition.headers).then((headers) => ({ type: "http" as const, name, url, headers })),
			);
		} else {
			skip(type === undefined ? "invalid server config" : "Antigravity accepts only stdio and http MCP servers");
		}
	}
	const servers = (await Promise.all(pending)).filter((server): server is McpServer => server !== undefined);
	return { servers, skipped };
}
