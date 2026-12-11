/**
 * Opt-in live smoke test against the installed, signed-in Antigravity CLI.
 *
 *   AGY_LIVE=1 bun test tests/live --timeout 600000
 *
 * Uses a fresh temporary workspace, inexpensive prompts, and only approves the one benign command
 * it asks for. Never part of `bun run test`. Optional: AGY_LIVE_MODEL (default gemini-4-neon),
 * AGY_LIVE_LEVEL (default xhigh).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock, RequestPermissionRequest } from "../../src/acp/types.ts";
import { DEFAULT_CONFIG } from "../../src/config/schema.ts";
import { NULL_SINK } from "../../src/diagnostics/logger.ts";
import { compareWithCli } from "../../src/models/discovery.ts";
import { RosterStore } from "../../src/models/store.ts";
import { buildChildEnv } from "../../src/runtime/process.ts";
import { listCliModels, resolveAgyBinary, runAgyCommand } from "../../src/runtime/binary.ts";
import { type AgyPayload, SessionManager } from "../../src/sessions/manager.ts";
import type { PermissionAsker } from "../../src/sessions/turn.ts";
import { RecordingSink, tempDir } from "../helpers.ts";

const LIVE = process.env.AGY_LIVE === "1";
const MODEL = process.env.AGY_LIVE_MODEL ?? "gemini-4-neon";
const LEVEL = process.env.AGY_LIVE_LEVEL ?? "xhigh";
const text = (t: string): ContentBlock[] => [{ type: "text", text: t }];

describe.skipIf(!LIVE)("live agy acp", () => {
	const state = tempDir("agy-live-state-");
	const workspace = tempDir("agy-live-ws-");
	const config = { ...DEFAULT_CONFIG };
	let roster: RosterStore;
	let manager: SessionManager;
	let payload: AgyPayload | undefined;
	const permissionLog: RequestPermissionRequest[] = [];

	beforeAll(() => {
		roster = new RosterStore(state.path);
		manager = new SessionManager({ clientVersion: "live-test", diagnostics: NULL_SINK, stateDir: state.path, roster, recordError: () => {} });
	});
	afterAll(async () => {
		await manager.shutdownAll();
		state.cleanup();
		workspace.cleanup();
	});

	test("1. discovers Gemini 4 Neon and its reasoning levels over ACP, consistent with `agy models`", async () => {
		await manager.refreshRoster(workspace.path, config);
		const neon = roster.roster?.models.find(m => m.id === MODEL);
		expect(neon?.selectable).toBe("verified");
		console.log(`[live] ${MODEL} levels: ${neon?.levels?.map(l => l.value).join(", ")}`);
		console.log(`[live] ${MODEL} variants: ${neon?.variants.map(v => `${v.id}→${v.level}`).join(", ")}`);
		expect(neon?.levels?.some(l => l.value === LEVEL)).toBe(true);
		const binary = resolveAgyBinary(undefined);
		const cli = await listCliModels(binary.realPath, buildChildEnv(config));
		expect(cli.error).toBeUndefined();
		const diff = compareWithCli(roster.roster!, cli.models);
		console.log(`[live] CLI vs ACP: ${JSON.stringify(diff)}`);
		expect(diff.cliOnly.filter(m => m.id.startsWith(MODEL))).toEqual([]);
	}, 120_000);

	test("2. every advertised Neon level is selectable and confirmed by the runtime", async () => {
		const { session } = await manager.prepare("live-levels", workspace.path, undefined, config);
		for (const level of roster.roster?.models.find(m => m.id === MODEL)?.levels ?? []) {
			await manager.select(session, { modelId: MODEL, level: level.value });
			expect(session.state).toMatchObject({ model: MODEL, level: level.value });
		}
		manager.release("live-levels");
	}, 60_000);

	test("3+4. selects XHigh and gets OK. for `Reply with OK.`", async () => {
		const { session } = await manager.prepare("live", workspace.path, undefined, config);
		await manager.select(session, { modelId: MODEL, level: LEVEL });
		expect(session.state).toMatchObject({ model: MODEL, level: LEVEL });
		const sink = new RecordingSink();
		const result = await manager.runTurn(session, text("Reply with OK."), "live-1", sink, async () => ({ outcome: { outcome: "cancelled" } }), undefined, config);
		console.log(`[live] reply=${JSON.stringify(sink.output)} usage=${JSON.stringify(result.usage)}`);
		expect(result.outcome).toBe("completed");
		expect(sink.output).toMatch(/\bOK\b/);
		payload = result.payload;
	}, 180_000);

	test("5. continues the same session", async () => {
		const { session } = await manager.prepare("live", workspace.path, payload, config);
		const sink = new RecordingSink();
		const result = await manager.runTurn(session, text("What exact text did you reply with last time? Answer in one line."), "live-2", sink, async () => ({ outcome: { outcome: "cancelled" } }), undefined, config);
		expect(result.outcome).toBe("completed");
		expect(sink.output).toMatch(/OK/);
		payload = result.payload;
	}, 180_000);

	test("6. runs one explicitly authorized benign command", async () => {
		const { session } = await manager.prepare("live", workspace.path, payload, config);
		const ask: PermissionAsker = async request => {
			permissionLog.push(request);
			const command = JSON.stringify(request.toolCall.rawInput ?? request.toolCall.title ?? "");
			const allow = request.options.find(o => o.kind === "allow_once");
			// Authorize exactly the requested benign write; anything else is refused.
			return allow && command.includes("agy-live") && command.includes("live.txt") && !/rm |sudo|curl|>>/.test(command)
				? { outcome: { outcome: "selected", optionId: allow.optionId } }
				: { outcome: { outcome: "cancelled" } };
		};
		const sink = new RecordingSink();
		const result = await manager.runTurn(session, text("Run exactly this shell command in the current directory: echo agy-live > live.txt   Then reply DONE."), "live-3", sink, ask, undefined, config);
		console.log(`[live] permission requests=${permissionLog.length} tools=${sink.tools.map(t => `${t.phase}:${t.status}`).join(",")}`);
		expect(result.outcome).toBe("completed");
		expect(existsSync(join(workspace.path, "live.txt"))).toBe(true);
		expect(readFileSync(join(workspace.path, "live.txt"), "utf8").trim()).toBe("agy-live");
		payload = result.payload;
	}, 240_000);

	test("7. cancels an active request", async () => {
		const { session } = await manager.prepare("live", workspace.path, payload, config);
		const controller = new AbortController();
		const sink = new RecordingSink();
		const cancelOnFirstOutput = {
			text: (d: string) => (sink.text(d), controller.abort()),
			thinking: (d: string) => (sink.thinking(d), controller.abort()),
			tool: sink.tool.bind(sink),
			status: sink.status.bind(sink),
		};
		const timer = setTimeout(() => controller.abort(), 20_000); // also cancel if it stays silent
		const result = await manager.runTurn(session, text("Write a 1500-word essay about lighthouses. Do not use tools."), "live-4", cancelOnFirstOutput, async () => ({ outcome: { outcome: "cancelled" } }), controller.signal, config);
		clearTimeout(timer);
		expect(result.outcome).toBe("cancelled");
		expect(result.unsettled).toBeUndefined();
		payload = result.payload;
	}, 120_000);

	test("8. restores the conversation in a new runtime process, then terminates cleanly", async () => {
		await manager.shutdownAll();
		const { session, reasons } = await manager.prepare("live", workspace.path, payload, config);
		expect(reasons).toEqual([]);
		expect(session.origin).toBe("resume");
		await manager.select(session, { modelId: MODEL, level: LEVEL });
		const sink = new RecordingSink();
		const result = await manager.runTurn(session, text("What file did you create earlier? Reply with just the file name."), "live-5", sink, async () => ({ outcome: { outcome: "cancelled" } }), undefined, config);
		expect(result.outcome).toBe("completed");
		expect(sink.output).toContain("live.txt");
		const pid = session.runtime.pid;
		await manager.shutdownAll();
		expect(pid && (() => { try { process.kill(pid, 0); return true; } catch { return false; } })()).toBe(false);
	}, 240_000);

	test("compares with the standalone CLI", async () => {
		const binary = resolveAgyBinary(undefined);
		const cli = await runAgyCommand(binary.realPath, ["-p", "Reply with OK.", "--model", `${MODEL}-${LEVEL}`], buildChildEnv(config), 180_000);
		console.log(`[live] standalone agy -p: exit=${cli.exitCode} stdout=${JSON.stringify(cli.stdout.trim())}`);
		expect(cli.exitCode).toBe(0);
		expect(cli.stdout).toMatch(/\bOK\b/);
	}, 200_000);
});
