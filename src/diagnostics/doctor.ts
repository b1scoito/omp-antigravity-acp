/**
 * `/antigravity doctor`: a Markdown report of the runtime, protocol, models and sessions.
 * Credentials are never read; authentication readiness is inferred from protocol behaviour.
 */

import type { AgyErrorRecord } from "../acp/errors.ts";
import type { AgyConfig } from "../config/schema.ts";
import { compareWithCli, type RosterComparison } from "../models/discovery.ts";
import type { Roster } from "../models/roster.ts";
import type { CliModel, ResolvedBinary } from "../runtime/binary.ts";
import type { AgyRuntime } from "../runtime/process.ts";
import type { LiveSession } from "../sessions/manager.ts";
import { scrubSecrets } from "./redact.ts";

export interface DoctorInput {
	ompVersion: string;
	pluginVersion: string;
	platform: string;
	cwd: string;
	config: AgyConfig;
	configSources: string[];
	configError?: string;
	binary?: ResolvedBinary;
	binaryError?: string;
	cliVersion?: string;
	runtime?: AgyRuntime;
	runtimeError?: string;
	runtimes: readonly AgyRuntime[];
	sessions: readonly LiveSession[];
	roster?: Roster;
	rosterCachedOnly: boolean;
	cliModels?: CliModel[];
	cliModelsError?: string;
	lastError?: AgyErrorRecord;
	protocolLogPath?: string;
	/** OMP MCP servers given to the latest Antigravity session (names only) and those skipped. */
	mcp?: { cwd: string; forwarded: string[]; skipped: Array<{ name: string; reason: string }> };
}

function yesNo(value: unknown): string {
	return value ? "yes" : "no";
}

function table(header: string[], rows: string[][]): string {
	const escape = (cell: string) => cell.replace(/\|/g, "\\|").replace(/\n/g, " ");
	return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map(r => `| ${r.map(escape).join(" | ")} |`)].join("\n");
}

function authReadiness(input: DoctorInput): string {
	if (input.lastError?.kind === "auth-required") return "**not signed in** — run `agy` once interactively (or `agy login`) to sign in; this extension never handles credentials";
	if (input.roster && !input.rosterCachedOnly) return "ready (the runtime opened sessions and listed models in this OMP process)";
	if (input.cliModels && input.cliModels.length > 0) return `signed in (\`agy models\` listed ${input.cliModels.length} models; ACP sessions not opened yet in this process)`;
	if (input.runtime?.state === "ready") return "runtime initialized; not yet confirmed by a session (run `/antigravity refresh`)";
	return "unknown (no runtime started)";
}

export function renderDoctor(input: DoctorInput): string {
	const out: string[] = ["# Antigravity ACP doctor", ""];
	out.push("## Versions", "");
	out.push(
		table(
			["component", "value"],
			[
				["Oh My Pi", input.ompVersion],
				["omp-antigravity-acp", input.pluginVersion],
				["Antigravity CLI", input.cliVersion ?? "unknown"],
				["ACP server", input.runtime?.state === "ready" ? `${input.runtime.initialize.agentInfo?.name ?? "?"} ${input.runtime.initialize.agentInfo?.version ?? "?"}` : "not running"],
				["Negotiated ACP protocol", input.runtime?.state === "ready" ? String(input.runtime.initialize.protocolVersion) : "—"],
				["Bun / platform", `${Bun.version} / ${input.platform}`],
			],
		),
		"",
	);

	out.push("## Runtime", "");
	if (input.binary) {
		out.push(`- executable: \`${input.binary.path}\`${input.binary.realPath !== input.binary.path ? ` → \`${input.binary.realPath}\`` : ""} (from ${input.binary.source})`);
	} else {
		out.push(`- executable: **not found** — ${input.binaryError ?? "unknown error"}`);
	}
	out.push(`- authentication: ${authReadiness(input)}`);
	if (input.runtimeError) out.push(`- start error: ${input.runtimeError}`);
	if (input.runtimes.length === 0) out.push("- processes: none running");
	else {
		out.push(
			"",
			table(
				["pid", "cwd", "state", "uptime", "sessions", "pending requests", "last message"],
				input.runtimes.map(r => [
					String(r.pid ?? "?"),
					r.cwd,
					r.state,
					`${Math.round((Date.now() - r.startedAt) / 1000)}s`,
					String(r.activeSessions),
					String(r.pendingRequests),
					r.lastInboundAt ? `${Math.round((Date.now() - r.lastInboundAt) / 1000)}s ago` : "—",
				]),
			),
		);
	}
	out.push("");

	const runtime = input.runtime?.state === "ready" ? input.runtime : undefined;
	if (runtime) {
		const init = runtime.initialize;
		const caps = init.agentCapabilities ?? {};
		const sessionCaps = caps.sessionCapabilities ?? {};
		out.push("## Agent capabilities", "");
		out.push(
			table(
				["capability", "value"],
				[
					["loadSession", yesNo(caps.loadSession)],
					["session/resume", yesNo(sessionCaps.resume)],
					["session/list", yesNo(sessionCaps.list)],
					["session/close", yesNo(sessionCaps.close)],
					["session/fork", yesNo(sessionCaps.fork)],
					["additionalDirectories", yesNo(sessionCaps.additionalDirectories)],
					["prompt: image / audio / embedded context", `${yesNo(caps.promptCapabilities?.image)} / ${yesNo(caps.promptCapabilities?.audio)} / ${yesNo(caps.promptCapabilities?.embeddedContext)}`],
					["MCP: http / sse", `${yesNo(caps.mcpCapabilities?.http)} / ${yesNo(caps.mcpCapabilities?.sse)}`],
					["auth methods", (init.authMethods ?? []).map(m => m.id).join(", ") || "—"],
					["vendor _meta keys", Object.keys(caps._meta ?? {}).join(", ") || "—"],
				],
			),
			"",
		);
		const warnings = runtime.warnings.slice(-5);
		if (warnings.length > 0) out.push("Recent protocol warnings:", "", ...warnings.map(w => `- ${w}`), "");
	}

	out.push("## Models (ACP session config options)", "");
	const roster = input.roster;
	if (!roster) {
		out.push("No roster discovered yet. Run `/antigravity refresh`.", "");
	} else {
		out.push(
			`- source: \`${roster.source}\` (model option \`${roster.modelConfigId || "—"}\`, reasoning option \`${roster.thoughtConfigId ?? "—"}\`, mode option \`${roster.modeConfigId ?? "—"}\`)`,
			`- discovered: ${roster.discoveredAt} with Antigravity ${roster.agentVersion ?? "?"}${input.rosterCachedOnly ? " (cached; not yet confirmed in this process)" : ""}${roster.complete ? "" : " (partial)"}`,
			...(roster.tier ? [`- account tier reported by the runtime: ${roster.tier}`] : []),
			...(roster.modes.length ? [`- modes: ${roster.modes.map(m => `\`${m.value}\``).join(", ")}`] : []),
			"",
			table(
				["model id (opaque)", "name", "selectable", "offered", "reasoning levels", "context", "variants mapped by the runtime"],
				roster.models.map(m => [
					`\`${m.id}\``,
					m.name,
					m.selectable + (m.rejection ? ` (${m.rejection})` : ""),
					yesNo(m.offered),
					m.levels === undefined ? "?" : m.levels.length === 0 ? "none" : m.levels.map(l => l.value).join(", "),
					m.contextWindow ? String(m.contextWindow) : "?",
					m.variants.map(v => `${v.id}→${v.level ?? "?"}`).join(", ") || "—",
				]),
			),
			"",
		);
	}

	out.push("## `agy models` vs ACP", "");
	if (input.cliModelsError) out.push(`\`agy models\` failed: ${input.cliModelsError}`, "");
	else if (!input.cliModels) out.push("Not compared (run `/antigravity doctor` with a discovered roster).", "");
	else if (roster) {
		const diff: RosterComparison = compareWithCli(roster, input.cliModels);
		const clean = diff.cliOnly.length + diff.acpOnly.length + diff.unselectable.length + diff.rejectedModels.length === 0;
		if (clean) out.push(`Consistent: all ${input.cliModels.length} CLI model ids are reachable through ACP.`, "");
		else {
			if (diff.cliOnly.length) out.push(`- in \`agy models\` but not reachable over ACP: ${diff.cliOnly.map(m => `\`${m.id}\``).join(", ")}`);
			if (diff.acpOnly.length) out.push(`- advertised over ACP but missing from \`agy models\`: ${diff.acpOnly.map(m => `\`${m.id}\``).join(", ")}`);
			if (diff.unselectable.length) out.push(`- legacy ACP ids the runtime refused: ${diff.unselectable.map(m => `\`${m.id}\` (${m.error ?? "?"})`).join(", ")}`);
			if (diff.rejectedModels.length) out.push(`- ACP model values that refused selection: ${diff.rejectedModels.map(m => `\`${m.id}\``).join(", ")}`);
			out.push("", "These differences come from the runtime and your account, not from this extension. Run `/antigravity refresh`; if they persist, compare with `agy` itself.", "");
		}
	}

	out.push("## Sessions", "");
	if (input.sessions.length === 0) out.push("No live Antigravity sessions in this OMP process.", "");
	else {
		out.push(
			table(
				["OMP session", "Antigravity session", "origin", "phase", "model", "level", "mode", "context", "turns"],
				input.sessions.map(s => [
					s.ompSessionId.slice(0, 8),
					s.agySessionId,
					s.origin,
					s.turn ? s.turn.phase : s.phase,
					s.state.model ?? "?",
					s.state.level ?? "—",
					s.state.mode ?? "—",
					s.usage ? `${s.usage.used}/${s.usage.size}` : "—",
					String(s.turns),
				]),
			),
			"",
		);
	}

	out.push("## MCP servers from OMP", "");
	if (!input.config.forwardMcpServers) out.push("Not forwarded (`forwardMcpServers: false`).", "");
	else if (!input.mcp) out.push("No Antigravity session opened yet in this OMP process.", "");
	else {
		out.push(`- project: \`${input.mcp.cwd}\``, `- forwarded: ${input.mcp.forwarded.length ? input.mcp.forwarded.map(name => `\`${name}\``).join(", ") : "none"}`, "");
		if (input.mcp.skipped.length) out.push(table(["server", "not forwarded because"], input.mcp.skipped.map(s => [s.name, s.reason])), "");
	}

	out.push("## Last error", "");
	out.push(input.lastError ? `\`${input.lastError.kind}\` at ${input.lastError.at}: ${scrubSecrets(input.lastError.message)}${input.lastError.detail ? `\n\n\`\`\`\n${scrubSecrets(input.lastError.detail)}\n\`\`\`` : ""}` : "none", "");

	out.push("## Configuration", "");
	if (input.configError) out.push(`**Invalid configuration:** ${input.configError}`, "");
	out.push(`- sources: ${input.configSources.length ? input.configSources.map(s => `\`${s}\``).join(", ") : "defaults only"}`);
	out.push(`- protocol log: ${input.protocolLogPath ? `\`${input.protocolLogPath}\` (categories: ${input.config.diagnostics.categories.join(", ")})` : "disabled"}`);
	out.push("", "```json", JSON.stringify(input.config, null, 2), "```", "");
	return out.join("\n");
}
