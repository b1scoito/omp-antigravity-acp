/**
 * `/antigravity` command family, on OMP's native pickers, dialogs and notifications.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { AgyError, asAgyError } from "../acp/errors.ts";
import { DEFAULT_CONFIG } from "../config/schema.ts";
import { type DoctorInput, renderDoctor } from "../diagnostics/doctor.ts";
import { compareWithCli } from "../models/discovery.ts";
import { rosterModel } from "../models/roster.ts";
import { checkTarget } from "../models/selection.ts";
import { buildChildEnv } from "../runtime/process.ts";
import { listCliModels, probeAgyVersion, resolveAgyBinary, runAgyCommand as runAgyCli } from "../runtime/binary.ts";
import { join } from "node:path";
import { startDelegate } from "./agent-hub.ts";
import { todoState } from "./todos.ts";
import { PROVIDER_ID } from "./ids.ts";
import { type ExtensionState, sessionIdOf } from "./state.ts";
import { showWorkerReport } from "./workers.ts";
import { isAgyPayload } from "../sessions/manager.ts";

interface Subcommand {
	name: string;
	description: string;
	/** Prompt for the argument when picked from the menu (undefined: runs without one). */
	argument?: string;
}

const SUBCOMMANDS: Subcommand[] = [
	{ name: "model", description: "Switch to an Antigravity model (picker, or model <id[:level]>)" },
	{ name: "effort", description: "Reasoning level for the current Antigravity model" },
	{ name: "mode", description: "Antigravity permission mode for this session" },
	{ name: "sessions", description: "Continue an Antigravity conversation of this project" },
	{ name: "commands", description: "Run one of Antigravity's own slash commands" },
	{ name: "compact", description: "Antigravity's native /compact for this conversation" },
	{ name: "steer", description: "Steer the running Antigravity turn", argument: "Message for the running turn" },
	{ name: "send", description: "Send text to Antigravity verbatim", argument: "Text (e.g. /goal …)" },
	{ name: "delegate", description: "Run a task on Antigravity in the Agent Hub", argument: "Task" },
	{ name: "status", description: "Runtime, session and model status" },
	{ name: "reports", description: "Read a local Antigravity worker's final reply" },
	{ name: "refresh", description: "Re-discover Antigravity models" },
	{ name: "doctor", description: "Diagnostics report" },
	{ name: "restart", description: "Stop Antigravity runtimes (they restart on next use)" },
	{ name: "logout", description: "Sign out of Antigravity (agy logout)" },
	{ name: "todos", description: "Restore the original OMP list without Antigravity's extra plan" },
];

const ESCALATING_MODES_CONFIRM = "This mode lets Antigravity approve actions itself (its own rules decide what still asks). Continue?";

export function registerCommands(pi: ExtensionAPI, state: ExtensionState): void {
	pi.registerCommand("antigravity", {
		description: "Antigravity: models, sessions, modes, diagnostics",
		getArgumentCompletions: prefix => {
			const [sub, ...rest] = prefix.split(" ");
			if (rest.length === 0) {
				return SUBCOMMANDS.filter(c => c.name.startsWith(sub ?? "")).map(c => ({ value: c.name, label: c.name, description: c.description }));
			}
			if (sub === "model") {
				const partial = rest.join(" ");
				return (state.roster.roster?.models ?? [])
					.filter(m => m.offered && m.selectable !== "rejected" && m.id.startsWith(partial))
					.map(m => ({ value: `model ${m.id}`, label: m.id, description: m.name }));
			}
			if (sub === "mode") {
				return (state.roster.roster?.modes ?? []).map(m => ({ value: `mode ${m.value}`, label: m.value, description: m.name }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const space = trimmed.indexOf(" ");
			const sub = space === -1 ? trimmed : trimmed.slice(0, space);
			const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();
			try {
				await dispatch(pi, state, ctx, sub, rest);
			} catch (error) {
				const agyError = asAgyError(error);
				state.lastError = agyError.toRecord();
				ctx.ui.notify(agyError.message, "error");
			} finally {
				ctx.ui.setWorkingMessage(undefined);
			}
		},
	});
}

/** The subcommand menu (`/antigravity` without arguments). */
async function menu(pi: ExtensionAPI, state: ExtensionState, ctx: ExtensionCommandContext): Promise<void> {
	const picked = await ctx.ui.select(
		"Antigravity",
		SUBCOMMANDS.map(c => ({ label: c.name, description: c.description })),
	);
	const command = SUBCOMMANDS.find(c => c.name === picked);
	if (!command) return;
	let rest = "";
	if (command.argument) {
		rest = (await ctx.ui.input(command.argument))?.trim() ?? "";
		if (!rest) return;
	}
	await dispatch(pi, state, ctx, command.name, rest);
}

async function dispatch(pi: ExtensionAPI, state: ExtensionState, ctx: ExtensionCommandContext, sub: string, rest: string): Promise<void> {
	const ompSessionId = sessionIdOf(state, ctx);
	if (ompSessionId) state.contexts.set(ompSessionId, ctx);
	switch (sub) {
		case "":
		case "help":
			return menu(pi, state, ctx);
		case "status":
			ctx.ui.notify(statusText(state, ompSessionId), "info");
			return;
		case "reports": {
			const session = ompSessionId ? state.manager.session(ompSessionId) : undefined;
			if (session) return showWorkerReport(ctx.ui, session.agySessionId);
			// A resumed OMP session has no live ACP connection until the first prompt.
			const branch = ctx.sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
				const saved: unknown = entry.message.providerPayload;
				if (!isAgyPayload(saved)) continue;
				if (saved.cwd === ctx.cwd) return showWorkerReport(ctx.ui, saved.sessionId);
				break;
			}
			return ctx.ui.notify("No Antigravity conversation in this workspace on the current branch.", "info");
		}
		case "refresh":
			return refresh(state, ctx);
		case "doctor":
			return doctor(state, ctx);
		case "restart": {
			const busy = state.manager.sessions.some(s => s.turn || s.workers?.count);
			if (busy && !(await ctx.ui.confirm("Restart Antigravity", "Antigravity still has work in progress. Stop its runtimes and interrupt that work?"))) return;
			await state.manager.shutdownAll();
			ctx.ui.notify("Antigravity stopped; it starts again on the next prompt.", "info");
			return;
		}
		case "logout":
			return logout(state, ctx);
		case "todos":
			return restoreTodos(pi, ctx);
		case "model":
		case "models":
			return selectModel(pi, state, ctx, rest);
		case "effort":
			return selectEffort(pi, state, ctx, rest);
		case "mode":
			return selectMode(state, ctx, ompSessionId, rest);
		case "sessions":
		case "attach":
			return attach(state, ctx, ompSessionId, rest);
		case "steer": {
			const turn = ompSessionId ? state.manager.session(ompSessionId)?.turn : undefined;
			if (!turn) throw new AgyError("busy", "No Antigravity turn is running in this session");
			if (!rest) throw new AgyError("protocol", "Usage: /antigravity steer <text>");
			turn.steer([{ type: "text", text: rest }]);
			return;
		}
		case "commands":
			return runAgyCommand(pi, state, ctx, ompSessionId);
		case "send":
			if (!rest) throw new AgyError("protocol", "Usage: /antigravity send <text>");
			requireAgyModel(ctx);
			await pi.sendUserMessage(rest);
			return;
		case "compact":
			requireAgyModel(ctx);
			await pi.sendUserMessage("/compact");
			return;
		case "delegate":
			if (!rest) throw new AgyError("protocol", "Usage: /antigravity delegate <task>");
			await startDelegate(state, ctx, rest, pi.getThinkingLevel());
			return;
		default:
			throw new AgyError("protocol", `Unknown subcommand "${sub}"`);
	}
}

/** Restore an earlier OMP list or remove a verified legacy plan phase. */
async function restoreTodos(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.isIdle()) throw new AgyError("busy", "Wait for the current reply to finish, then run /antigravity todos again.");
	const { restorable, confirmRemoval, source } = todoState(ctx.sessionManager.getBranch());
	if (!restorable) {
		ctx.ui.notify("No Antigravity plan to remove from the session's todo list.", "info");
		return;
	}
	if (confirmRemoval) {
		const titles = confirmRemoval.map(task => `- ${task.content}`).join("\n");
		if (!ctx.hasUI || !(await ctx.ui.confirm("Remove the extra Tasks phase?", `An earlier plan used this phase, but the latest updates couldn't be verified. Remove only these tasks?\n\n${titles}`))) return;
		if (!ctx.isIdle() || todoState(ctx.sessionManager.getBranch()).source !== source) {
			throw new AgyError("busy", "The todo list changed. Run /antigravity todos again.");
		}
	}
	const count = restorable.reduce((sum, phase) => sum + phase.tasks.length, 0);
	pi.appendEntry("user_todo_edit", { phases: restorable });
	// OMP reads the todo list from the branch when it loads the session.
	await ctx.reload();
	ctx.ui.notify(`Restored the todo list: ${count} tasks in ${restorable.length} phases.`, "info");
}

/** The official `agy logout`: Antigravity forgets its saved sign-in; OMP's `/login` signs in again. */
async function logout(state: ExtensionState, ctx: ExtensionCommandContext): Promise<void> {
	if (!(await ctx.ui.confirm("Sign out of Antigravity", "Stops Antigravity in OMP and runs `agy logout`, which clears its saved sign-in for every agy client on this machine. Continue?"))) return;
	const { config } = state.loadConfig(ctx.cwd);
	ctx.ui.setWorkingMessage("Signing out of Antigravity…");
	await state.manager.shutdownAll();
	const result = await runAgyCli(resolveAgyBinary(config.agyPath).realPath, ["logout"], buildChildEnv(config), 30_000);
	if (result.exitCode !== 0) {
		throw new AgyError("auth-required", `\`agy logout\` failed${result.timedOut ? " (timed out)" : `: ${(result.stderr || result.stdout).trim().slice(0, 300)}`}`);
	}
	ctx.ui.notify("Signed out of Antigravity. Use /login → \"Antigravity (agy CLI)\" to sign in again.", "info");
}

function requireAgyModel(ctx: ExtensionCommandContext): void {
	if (ctx.model?.provider !== PROVIDER_ID) {
		throw new AgyError("model-selection", `The current model is not an Antigravity model. Switch with /antigravity model first.`);
	}
}

function statusText(state: ExtensionState, ompSessionId: string | undefined): string {
	const roster = state.roster.roster;
	const lines = [
		roster
			? `Antigravity ${roster.agentVersion ?? "?"}: ${roster.models.filter(m => m.offered).length} models${state.roster.cachedOnly ? " (cached)" : ""}`
			: "Antigravity: models not discovered yet",
	];
	const session = ompSessionId ? state.manager.session(ompSessionId) : undefined;
	if (session) {
		lines.push(
			`Conversation ${session.agySessionId.slice(0, 8)}${session.title ? ` "${session.title}"` : ""}: ${session.turn ? "running" : session.phase}`,
			`${session.state.model ?? "?"}${session.state.level ? ` · ${session.state.level}` : ""} · mode ${session.state.mode ?? "?"}${session.usage ? ` · ${Math.round((session.usage.used / session.usage.size) * 100)}% context` : ""}`,
		);
		lines.push(session.native?.status ?? "OMP MCP: not connected");
		if (session.workers?.count) lines.push("Antigravity workers (monitored, not controlled by OMP):", ...session.workers.summary());
	}
	if (state.lastError) lines.push(`Last error: ${state.lastError.message}`);
	return lines.join("\n");
}

async function refresh(state: ExtensionState, ctx: ExtensionCommandContext): Promise<void> {
	const { config } = state.loadConfig(ctx.cwd);
	ctx.ui.setWorkingMessage("Discovering Antigravity models…");
	await state.manager.refreshRoster(ctx.cwd, config);
	const cli = await listCliModels(resolveAgyBinary(config.agyPath).realPath, buildChildEnv(config));
	state.cliModels = { at: new Date().toISOString(), models: cli.models, ...(cli.error ? { error: cli.error } : {}) };
	const roster = state.roster.roster;
	const offered = roster?.models.filter(m => m.offered && m.selectable !== "rejected") ?? [];
	const missing = roster && !cli.error ? compareWithCli(roster, cli.models).cliOnly : [];
	ctx.ui.notify(
		`${offered.length} Antigravity models: ${offered.map(m => m.name).join(", ")}${missing.length ? `\nNot available over ACP: ${missing.map(m => m.id).join(", ")}` : ""}`,
		missing.length ? "warning" : "info",
	);
}

/** Writes the full report next to the extension state and tells where; problems are summarized. */
async function doctor(state: ExtensionState, ctx: ExtensionCommandContext): Promise<void> {
	let loaded;
	let configError: string | undefined;
	try {
		loaded = state.loadConfig(ctx.cwd);
	} catch (error) {
		configError = (error as Error).message;
	}
	const config = loaded?.config ?? DEFAULT_CONFIG;
	const input: DoctorInput = {
		ompVersion: state.ompVersion,
		pluginVersion: state.pluginVersion,
		platform: `${process.platform}-${process.arch}`,
		cwd: ctx.cwd,
		config,
		configSources: loaded?.sources ?? [],
		...(configError ? { configError } : {}),
		runtimes: state.manager.runtimes,
		sessions: state.manager.sessions,
		...(state.roster.roster ? { roster: state.roster.roster } : {}),
		rosterCachedOnly: state.roster.cachedOnly,
		...(state.lastError ? { lastError: state.lastError } : {}),
		...(state.protocolLogPath ? { protocolLogPath: state.protocolLogPath } : {}),
		...(state.mcp ? { mcp: state.mcp } : {}),
	};
	ctx.ui.setWorkingMessage("Running Antigravity diagnostics…");
	{
		const env = buildChildEnv(config);
		try {
			input.binary = resolveAgyBinary(config.agyPath);
			const version = await probeAgyVersion(input.binary.realPath, env);
			if (version) input.cliVersion = version;
		} catch (error) {
			input.binaryError = (error as Error).message;
		}
		if (input.binary) {
			try {
				input.runtime = await state.manager.acquire(ctx.cwd, config);
			} catch (error) {
				input.runtimeError = asAgyError(error).message;
			}
			if (input.roster) {
				const cli = await listCliModels(input.binary.realPath, env);
				state.cliModels = { at: new Date().toISOString(), models: cli.models, ...(cli.error ? { error: cli.error } : {}) };
				if (cli.error) input.cliModelsError = cli.error;
				else input.cliModels = cli.models;
			}
		}
		input.runtimes = state.manager.runtimes;
		if (state.lastError) input.lastError = state.lastError;
	}
	const path = join(state.stateDir, "doctor.md");
	await Bun.write(path, renderDoctor(input));
	const problems = [configError, input.binaryError, input.runtimeError, input.cliModelsError].filter((p): p is string => Boolean(p));
	const summary = problems.length
		? problems.join("\n")
		: `Antigravity ${input.cliVersion ?? "?"} OK: runtime ready, ${input.roster?.models.filter(m => m.offered).length ?? 0} models`;
	ctx.ui.notify(`${summary}\nReport: ${path}`, problems.length ? "error" : "info");
}

async function selectModel(pi: ExtensionAPI, state: ExtensionState, ctx: ExtensionCommandContext, rest: string): Promise<void> {
	const roster = state.roster.roster;
	if (!roster) throw new AgyError("model-selection", "No Antigravity models discovered yet. Run /antigravity refresh.");
	let id = rest;
	let level: string | undefined;
	if (!id) {
		const choices = roster.models.filter(m => m.offered && m.selectable !== "rejected");
		const picked = await ctx.ui.select("Antigravity model", choices.map(m => `${m.id} — ${m.name}`));
		if (!picked) return;
		id = picked.split(" — ")[0] ?? picked;
		const levels = rosterModel(roster, id)?.levels ?? [];
		if (levels.length > 0) {
			const pickedLevel = await ctx.ui.select(`Reasoning level for ${id}`, levels.map(l => `${l.value} — ${l.name}`));
			if (pickedLevel) level = pickedLevel.split(" — ")[0];
		}
	} else {
		// Model ids are opaque and may contain ":"; only a suffix naming an offered level is a level.
		const colon = id.lastIndexOf(":");
		if (colon > 0 && !rosterModel(roster, id)) {
			level = id.slice(colon + 1);
			id = id.slice(0, colon);
		}
	}
	checkTarget(roster, { modelId: id, ...(level ? { level } : {}) });
	const model = ctx.models.resolve(`${PROVIDER_ID}/${id}`);
	if (!model || model.provider !== PROVIDER_ID) {
		throw new AgyError("model-selection", `OMP has no model ${PROVIDER_ID}/${id} registered; run /antigravity refresh.`);
	}
	if (!(await pi.setModel(model))) throw new AgyError("model-selection", `OMP refused to switch to ${PROVIDER_ID}/${id}`);
	if (level) pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
	ctx.ui.notify(`Model: ${PROVIDER_ID}/${id}${level ? ` at ${level}` : ""}. The runtime confirms the selection on the next prompt.`, "info");
}

async function selectEffort(pi: ExtensionAPI, state: ExtensionState, ctx: ExtensionCommandContext, rest: string): Promise<void> {
	requireAgyModel(ctx);
	const id = ctx.model?.id ?? "";
	const levels = rosterModel(state.roster.roster, id)?.levels ?? [];
	if (levels.length === 0) throw new AgyError("model-selection", `${id} has no selectable reasoning level`);
	let level = rest;
	if (!level) {
		const picked = await ctx.ui.select(`Reasoning level for ${id}`, levels.map(l => `${l.value} — ${l.name}`));
		if (!picked) return;
		level = picked.split(" — ")[0] ?? picked;
	}
	checkTarget(state.roster.roster, { modelId: id, level });
	pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
	ctx.ui.notify(`Reasoning level: ${level}`, "info");
}

async function selectMode(state: ExtensionState, ctx: ExtensionCommandContext, ompSessionId: string | undefined, rest: string): Promise<void> {
	const modes = state.roster.roster?.modes ?? [];
	if (modes.length === 0) throw new AgyError("model-selection", "The runtime advertises no mode option (run /antigravity refresh)");
	if (!ompSessionId) throw new AgyError("protocol", "This OMP session has no id");
	let mode = rest;
	if (!mode) {
		const picked = await ctx.ui.select("Antigravity mode", modes.map(m => `${m.value} — ${m.name}`));
		if (!picked) return;
		mode = picked.split(" — ")[0] ?? picked;
	}
	if (!modes.some(m => m.value === mode)) throw new AgyError("model-selection", `Unknown mode "${mode}". Offered: ${modes.map(m => m.value).join(", ")}`);
	if (mode !== "default" && mode !== "plan" && !(await ctx.ui.confirm(`Antigravity mode: ${mode}`, ESCALATING_MODES_CONFIRM))) return;
	await state.manager.setModeOverride(ompSessionId, mode);
	ctx.ui.notify(`Antigravity mode for this session: ${mode}`, "info");
}

/** Pick (or name) an Antigravity conversation of this project and continue it in this OMP session. */
async function attach(state: ExtensionState, ctx: ExtensionCommandContext, ompSessionId: string | undefined, rest: string): Promise<void> {
	if (!ompSessionId) throw new AgyError("protocol", "This OMP session has no id");
	const { config } = state.loadConfig(ctx.cwd);
	let agySessionId = rest;
	if (!agySessionId) {
		ctx.ui.setWorkingMessage("Listing Antigravity conversations…");
		const runtime = await state.manager.acquire(ctx.cwd, config);
		if (!runtime.initialize.agentCapabilities?.sessionCapabilities?.list) throw new AgyError("protocol", "This Antigravity version cannot list conversations");
		// agy 1.5.29 ignores the cwd filter; never offer another project's conversations here.
		const sessions = (await runtime.listSessions(ctx.cwd)).sessions.filter(s => s.cwd === ctx.cwd);
		ctx.ui.setWorkingMessage(undefined);
		if (sessions.length === 0) {
			ctx.ui.notify("No Antigravity conversations for this project yet", "info");
			return;
		}
		const current = state.manager.session(ompSessionId)?.agySessionId;
		const options = sessions.map(s => ({
			label: `${s.title || s.sessionId.slice(0, 8)}${s.sessionId === current ? " (current)" : ""}`,
			description: `${s.updatedAt ? new Date(s.updatedAt).toLocaleString() : ""} · ${s.sessionId.slice(0, 8)}`,
			id: s.sessionId,
		}));
		const picked = await ctx.ui.select("Continue Antigravity conversation", options.map(({ label, description }) => ({ label, description })));
		const choice = options.find(o => o.label === picked);
		if (!choice || choice.id === current) return;
		agySessionId = choice.id;
	}
	ctx.ui.setWorkingMessage("Opening Antigravity conversation…");
	const session = await state.manager.attach(ompSessionId, ctx.cwd, agySessionId, config);
	ctx.ui.notify(`Continuing ${session.title ? `"${session.title}"` : `conversation ${session.agySessionId.slice(0, 8)}`} with your next message`, "info");
}

/** Pick one of Antigravity's own slash commands and send it as the next message. */
async function runAgyCommand(pi: ExtensionAPI, state: ExtensionState, ctx: ExtensionCommandContext, ompSessionId: string | undefined): Promise<void> {
	requireAgyModel(ctx);
	const session = ompSessionId ? state.manager.session(ompSessionId) : undefined;
	if (!session || session.commands.length === 0) throw new AgyError("protocol", "Antigravity has not announced its commands yet; send a message first");
	const picked = await ctx.ui.select(
		"Antigravity commands",
		session.commands.map(c => ({ label: `/${c.name}`, ...(c.description ? { description: c.description } : {}) })),
	);
	if (!picked) return;
	const argument = await ctx.ui.input(`${picked} arguments (optional)`);
	if (argument === undefined) return;
	await pi.sendUserMessage(argument.trim() ? `${picked} ${argument.trim()}` : picked);
}
