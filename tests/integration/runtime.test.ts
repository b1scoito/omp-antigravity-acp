/**
 * End-to-end against the mock ACP agent (real subprocess, real stdio transport).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock } from "../../src/acp/types.ts";
import { JsonlDiagnosticSink } from "../../src/diagnostics/logger.ts";
import { type AgyPayload, chainDigest, GENESIS_DIGEST } from "../../src/sessions/manager.ts";
import { approve, denyAll, type Harness, harness, pidAlive, RecordingSink, tempDir, testConfig } from "../helpers.ts";

const open: Harness[] = [];
afterEach(async () => {
	for (const h of open.splice(0)) await h.cleanup();
});

function start(scenario: Record<string, unknown> = {}, diagnostics?: JsonlDiagnosticSink): Harness {
	const h = harness(scenario, diagnostics);
	open.push(h);
	return h;
}

const text = (t: string): ContentBlock[] => [{ type: "text", text: t }];
const chunk = (t: string, messageId = "step-1") => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, messageId } });
const thought = (t: string) => ({ update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: t }, messageId: "step-1" } });
const endTurn = { respond: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 50, thoughtTokens: 3, totalTokens: 157 } } };

describe("initialization and discovery", () => {
	test("discovers models, levels and the runtime's own variant mapping", async () => {
		const h = start();
		const cwd = tempDir().path;
		await h.manager.refreshRoster(cwd, testConfig());
		const roster = h.roster.roster;
		expect(roster?.agentVersion).toBe("9.9.9");
		expect(roster?.tier).toBe("Mock Tier");
		expect(roster?.models.map(m => [m.id, m.selectable, (m.levels ?? []).map(l => l.value).join(",")])).toEqual([
			["gemini-4-neon", "verified", "low,medium,high,xhigh"],
			["gemini-4-carbon", "verified", "low,medium,high"],
			["gemini-pro-orchestrator-neon", "verified", ""],
		]);
		const neon = roster?.models[0];
		expect(neon?.variants.map(v => `${v.id}->${v.level}`)).toEqual([
			"gemini-4-neon-low->low",
			"gemini-4-neon-medium->medium",
			"gemini-4-neon-high->high",
			"gemini-4-neon-xhigh->xhigh",
		]);
		expect(roster?.unmappedLegacy).toEqual([]);
		// The discovery session was closed; the cache file is private.
		const { statSync } = await import("node:fs");
		// Windows has no POSIX modes (files are private through the user profile ACL).
		if (process.platform !== "win32") expect(statSync(h.roster.path).mode & 0o777).toBe(0o600);
	});

	test("opaque ids are never rewritten and new models appear without code changes", async () => {
		const families = [
			{ value: "models/gemini-5-ultra@2027-01", name: "Gemini 5 Ultra", levels: ["dynamic", "max"] },
			{ value: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "xhigh"] },
		];
		const h = start({ families, legacy: [{ modelId: "gemini-5-ultra-max", name: "x", family: "models/gemini-5-ultra@2027-01", level: "max" }] });
		const cwd = tempDir().path;
		await h.manager.refreshRoster(cwd, testConfig());
		expect(h.roster.roster?.models.map(m => m.id)).toEqual(["models/gemini-5-ultra@2027-01", "gemini-4-neon"]);
		expect(h.roster.roster?.models[0]?.variants).toEqual([{ id: "gemini-5-ultra-max", name: "x", level: "max" }]);
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, testConfig());
		await h.manager.select(session, { modelId: "models/gemini-5-ultra@2027-01", level: "dynamic" });
		expect(session.state).toMatchObject({ model: "models/gemini-5-ultra@2027-01", level: "dynamic" });
	});

	test("a model the runtime silently swaps is marked rejected, not offered as selectable", async () => {
		const h = start({ misreport: { "gemini-4-carbon": "gemini-4-neon" } });
		await h.manager.refreshRoster(tempDir().path, testConfig());
		const carbon = h.roster.roster?.models.find(m => m.id === "gemini-4-carbon");
		expect(carbon?.selectable).toBe("rejected");
		expect(carbon?.rejection).toContain("gemini-4-neon");
	});

	test("survives byte-chunked frames, reversed response order and stdout noise", async () => {
		const h = start({ chunkBytes: 97, reverseResponses: true, noiseOnStart: true });
		const cwd = tempDir().path;
		await h.manager.refreshRoster(cwd, testConfig());
		expect(h.roster.roster?.models.length).toBe(3);
		expect(h.manager.runtimes[0]?.warnings.some(w => w.includes("non-JSON"))).toBe(true);
	});

	test("auth_required is actionable and the runtime is replaced on next use (agy signs in only at boot)", async () => {
		const h = start({ authRequired: true });
		const cwd = tempDir().path;
		const config = testConfig();
		const error = await h.manager.prepare("omp-1", cwd, undefined, config).catch(e => e);
		expect(error.kind).toBe("auth-required");
		expect(error.message).toContain("agy models");
		const firstPid = h.manager.runtimes[0]?.pid;
		await h.manager.prepare("omp-1", cwd, undefined, config).catch(() => undefined);
		expect(h.manager.runtimes[0]?.pid).not.toBe(firstPid);
		expect(pidAlive(firstPid)).toBe(false);
	});

	test("rejects a runtime that negotiates another protocol version", async () => {
		const h = start({ protocolVersion: 2 });
		const error = await h.manager.refreshRoster(tempDir().path, testConfig()).catch(e => e);
		expect(error.kind).toBe("protocol");
		expect(error.message).toContain("protocol version 2");
	});
});

describe("turns", () => {
	test("streams thinking, text and tool activity; reports usage; records the payload chain", async () => {
		const h = start({
			prompts: {
				"do work": [
					thought("Planning."),
					{ update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "echo hi", kind: "execute", status: "pending" } },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi" } }] } },
					{ update: { sessionUpdate: "usage_update", used: 157, size: 1048576 } },
					chunk("Done."),
					endTurn,
				],
			},
		});
		const cwd = tempDir().path;
		const config = testConfig();
		await h.manager.refreshRoster(cwd, config);
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		await h.manager.select(session, { modelId: "gemini-4-neon", level: "xhigh" });
		const sink = new RecordingSink();
		const prompt = text("do work");
		const result = await h.manager.runTurn(session, prompt, "k1", sink, denyAll, undefined, config);
		expect(result.outcome).toBe("completed");
		expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 7, cachedReadTokens: 50, thoughtTokens: 3 });
		expect(sink.order).toEqual(["thinking:Planning.", "tool:start:pending", "tool:end:completed", "text:Done."]);
		expect(sink.tools[1]?.output).toBe("hi");
		expect(session.usage).toEqual({ used: 157, size: 1048576 });
		expect(result.payload).toEqual({ type: "ompAntigravityAcp", v: 1, sessionId: session.agySessionId, cwd, digest: chainDigest(GENESIS_DIGEST, prompt), turns: 1, messageId: "step-1" });
		// The context window reported during a live turn is recorded for that model.
		expect(h.roster.roster?.models[0]?.contextWindow).toBe(1048576);
	});

	test("permission requests reach the asker; no UI means never approved", async () => {
		const permission = {
			permission: {
				toolCall: { toolCallId: "t1", title: "rm x", kind: "execute", status: "pending" },
				options: [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "deny", name: "Deny", kind: "reject_once" },
				],
			},
		};
		const h = start({ prompts: { go: [permission, endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const approved = new RecordingSink();
		await h.manager.runTurn(session, text("go 1"), "k1", approved, approve("allow_once"), undefined, config);
		expect(approved.output).toBe("[permission selected:allow]");
		const denied = new RecordingSink();
		await h.manager.runTurn(session, text("go 2"), "k2", denied, denyAll, undefined, config);
		expect(denied.output).toBe("[permission cancelled]");
	});

	test("cancellation sends session/cancel and ends with cancelled; the session stays usable", async () => {
		const h = start({ prompts: { long: [chunk("partial"), { sleep: 30_000 }, endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const controller = new AbortController();
		const sink = new RecordingSink();
		const turn = h.manager.runTurn(session, text("long"), "k1", { ...sink, text: (d: string) => (sink.text(d), controller.abort()), thinking: d => sink.thinking(d), tool: e => sink.tool(e), status: s => sink.status(s) }, denyAll, controller.signal, config);
		const result = await turn;
		expect(result.outcome).toBe("cancelled");
		expect(result.unsettled).toBeUndefined();
		// OMP drops an interrupted turn without output: continuing from the previous branch head keeps the session.
		const again = await h.manager.prepare("omp-1", cwd, undefined, config);
		expect(again.session).toBe(session);
		expect(again.reasons).toEqual([]);
		const next = await h.manager.runTurn(session, text("hello"), "k2", new RecordingSink(), denyAll, undefined, config);
		expect(next.outcome).toBe("completed");
	});

	test("closing OMP before the cancellation acknowledgement preserves the interrupted head", async () => {
		const h = start({ ignoreCancel: true, prompts: { long: [{ waitForCancel: true }] } });
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const esc = new AbortController();
		const run = await h.manager.startTurn(session, text("long"), "k1", new RecordingSink(), denyAll, esc.signal, config);
		const checkpoint = h.manager.interruptedPayload(session);
		esc.abort();
		await h.manager.shutdownAll();
		expect((await run.done).outcome).toBe("cancelled");
		const restored = await h.manager.prepare("omp-1", cwd, checkpoint, config);
		expect(restored.session.agySessionId).toBe(session.agySessionId);
	});

	test("a reply aborted while the cancelled turn settles does not take the turn of the reply after it", async () => {
		const h = start({ ignoreCancel: true, prompts: { long: [{ sleep: 700 }, endTurn], third: [chunk("Third."), endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig({}, { cancelGraceMs: 500 });
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const abortFirst = new AbortController();
		const first = h.manager.runTurn(session, text("long"), "k1", new RecordingSink(), denyAll, abortFirst.signal, config);
		abortFirst.abort();
		await first;
		expect(session.unsettled).toBeDefined();
		const abortSecond = new AbortController();
		const second = h.manager.startTurn(session, text("second"), "k2", new RecordingSink(), denyAll, abortSecond.signal, config);
		const sink = new RecordingSink();
		const third = h.manager.startTurn(session, text("third"), "k3", sink, denyAll, undefined, config);
		abortSecond.abort();
		await expect(second).rejects.toMatchObject({ kind: "cancelled" });
		const run = await third;
		expect(session.turn).toBe(run.turn);
		expect((await run.done).finalText).toBe("Third.");
	});

	test("a runtime that ignores session/cancel leaves the session unsettled; the next turn does not overlap it", async () => {
		const h = start({ ignoreCancel: true, prompts: { long: [{ sleep: 30_000 }, endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig({}, { cancelGraceMs: 200 });
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const controller = new AbortController();
		const turn = h.manager.runTurn(session, text("long"), "k1", new RecordingSink(), denyAll, controller.signal, config);
		controller.abort();
		const result = await turn;
		expect(result.outcome).toBe("cancelled");
		expect(result.unsettled).toBeDefined();
		expect(session.unsettled).toBeDefined();
		const error = await h.manager.runTurn(session, text("hello"), "k2", new RecordingSink(), denyAll, undefined, config).catch(e => e);
		expect(error.kind).toBe("busy");
	});

	test("inactivity while the process is alive is reported as inactivity, not death", async () => {
		const h = start({ prompts: { quiet: [chunk("start"), { sleep: 30_000 }, endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig({}, { inactivityMs: 1_200, quietNoticeMs: 400 });
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const sink = new RecordingSink();
		const result = await h.manager.runTurn(session, text("quiet"), "k1", sink, denyAll, undefined, config);
		expect(result.outcome).toBe("failed");
		expect(result.error?.kind).toBe("inactivity-timeout");
		expect(sink.statuses.some(s => s?.includes("runtime alive"))).toBe(true);
		expect(pidAlive(session.runtime.pid)).toBe(true);
	}, 10_000);

	test("silence while a background command runs is waiting, not inactivity", async () => {
		const h = start({
			prompts: {
				build: [
					chunk("Building."),
					{ update: { sessionUpdate: "tool_call", toolCallId: "b1", title: "cargo build", kind: "execute", status: "in_progress" } },
					{ sleep: 2_000 },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "b1", status: "completed" } },
					chunk("Built."),
					endTurn,
				],
			},
		});
		const cwd = tempDir().path;
		const config = testConfig({}, { inactivityMs: 1_000, quietNoticeMs: 300 });
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const sink = new RecordingSink();
		const result = await h.manager.runTurn(session, text("build"), "k1", sink, denyAll, undefined, config);
		expect(result.outcome).toBe("completed");
		expect(sink.statuses.some(s => s?.startsWith("Waiting on cargo build"))).toBe(true);
	}, 10_000);

	test("first-event timeout is distinct from inactivity", async () => {
		const h = start({ prompts: { silent: [{ sleep: 30_000 }, endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig({}, { firstEventMs: 1_000 });
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const result = await h.manager.runTurn(session, text("silent"), "k1", new RecordingSink(), denyAll, undefined, config);
		expect(result.error?.kind).toBe("first-event-timeout");
	}, 10_000);

	test("explicit upstream 429s are classified as rate limiting, never retried", async () => {
		const h = start({
			prompts: {
				rpc: [{ error: { code: -32603, message: "API error: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)." } }],
				notice: [chunk("⚠ Individual quota reached. Resets in 4h2m.", "step-9"), endTurn],
			},
		});
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const viaRpc = await h.manager.runTurn(session, text("rpc"), "k1", new RecordingSink(), denyAll, undefined, config);
		expect(viaRpc.error?.kind).toBe("rate-limited");
		const viaNotice = await h.manager.runTurn(session, text("notice"), "k2", new RecordingSink(), denyAll, undefined, config);
		expect(viaNotice.error?.kind).toBe("rate-limited");
		expect(viaNotice.error?.message).toContain("Individual quota reached");
		// Nothing ran before the failure, so OMP may retry the same input like any provider request.
		h.manager.assertNotDelivered("omp-1", "k1");
		const retry = await h.manager.runTurn(session, text("rpc"), "k1", new RecordingSink(), denyAll, undefined, config);
		expect(retry.error?.kind).toBe("rate-limited");
	});

	test("unexpected runtime exit fails the turn with the exit and the next prepare starts a new runtime", async () => {
		const h = start({ prompts: { die: [chunk("bye"), { stderr: "fatal: boom" }, { exit: 3 }] } });
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const firstPid = session.runtime.pid;
		const result = await h.manager.runTurn(session, text("die"), "k1", new RecordingSink(), denyAll, undefined, config);
		expect(result.error?.kind).toBe("runtime-terminated");
		expect(result.error?.message).toContain("code 3");
		const again = await h.manager.prepare("omp-1", cwd, result.payload, config);
		expect(again.session.runtime.pid).not.toBe(firstPid);
		expect(again.session.origin).toBe("resume");
	});

	test("native steering: the newest prompt's answer ends the turn", async () => {
		const h = start({ prompts: { essay: [chunk("Lighthouses…"), { sleep: 30_000 }, endTurn], STEER: [chunk(" STEERED", "step-3"), endTurn] } });
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const sink = new RecordingSink();
		const turn = h.manager.runTurn(session, text("essay"), "k1", { ...sink, text: (d: string) => { sink.text(d); if (d.startsWith("Light")) session.turn?.steer(text("STEER")); }, thinking: d => sink.thinking(d), tool: e => sink.tool(e), status: s => sink.status(s) }, denyAll, undefined, config);
		const result = await turn;
		expect(result.outcome).toBe("completed");
		expect(sink.output).toBe("Lighthouses… STEERED");
	});
});

describe("sessions", () => {
	test("restores via session/resume and reapplies the selection the runtime forgot", async () => {
		const h = start();
		const cwd = tempDir().path;
		const config = testConfig();
		await h.manager.refreshRoster(cwd, config);
		const first = await h.manager.prepare("omp-1", cwd, undefined, config);
		await h.manager.select(first.session, { modelId: "gemini-4-neon", level: "low" });
		const result = await h.manager.runTurn(first.session, text("hi"), "k1", new RecordingSink(), denyAll, undefined, config);
		await h.manager.shutdownAll();

		const restored = await h.manager.prepare("omp-1", cwd, result.payload, config);
		expect(restored.reasons).toEqual([]);
		expect(restored.session.origin).toBe("resume");
		expect(restored.session.agySessionId).toBe(first.session.agySessionId);
		expect(restored.session.state.level).toBe("xhigh"); // runtime default, like agy 1.5.29
		await h.manager.select(restored.session, { modelId: "gemini-4-neon", level: "low" });
		expect(restored.session.state.level).toBe("low");
	});

	test("a rewound branch forks the conversation after its own last turn; without a fork point or conversation it starts a new one", async () => {
		const record = join(tempDir().path, "inbound.jsonl");
		const servers = [{ name: "docs", command: "docs-mcp", args: ["--stdio"], env: [{ name: "TOKEN", value: "s3cret" }] }];
		const h = harness({ recordPath: record }, undefined, { mcpServers: async () => servers });
		open.push(h);
		const cwd = tempDir().path;
		const config = testConfig();
		const first = await h.manager.prepare("omp-1", cwd, undefined, config, ["/extra/root"]);
		const turn1 = await h.manager.runTurn(first.session, text("one"), "k1", new RecordingSink(), denyAll, undefined, config);
		await h.manager.runTurn(first.session, text("two"), "k2", new RecordingSink(), denyAll, undefined, config);
		// Rewinding to turn 1 in OMP: Antigravity branches after that turn, with the same MCP servers.
		const rewound = await h.manager.prepare("omp-1", cwd, turn1.payload, config);
		expect(rewound.session.origin).toBe("fork");
		expect(rewound.session.agySessionId).not.toBe(first.session.agySessionId);
		expect(rewound.session.digest).toBe(turn1.payload.digest);
		const inbound = readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
		const fork = inbound.find(m => m.method === "session/fork");
		expect(fork?.params).toMatchObject({ sessionId: first.session.agySessionId, cwd, mcpServers: servers, _meta: { jetbrains: { air: { fork: { messageId: "step-1" } } } } });
		// OMP's extra workspace roots (/add-dir) go along with the session.
		expect(inbound.find(m => m.method === "session/new")?.params).toMatchObject({ cwd, mcpServers: servers, additionalDirectories: ["/extra/root"] });

		// A payload recorded before fork points existed: a new conversation, said so.
		const { messageId: _, ...legacy } = turn1.payload;
		const fresh = await h.manager.prepare("omp-1", cwd, legacy, config);
		expect(fresh.session.origin).toBe("new");
		expect(fresh.reasons.join(" ")).toContain("no fork point");

		const ghost: AgyPayload = { type: "ompAntigravityAcp", v: 1, sessionId: "vanished", cwd, digest: "x", turns: 3 };
		const missing = await h.manager.prepare("omp-2", cwd, ghost, config);
		expect(missing.reasons.join(" ")).toContain("Could not restore");
		expect(missing.session.origin).toBe("new");

		const otherProject = await h.manager.prepare("omp-3", tempDir().path, turn1.payload, config);
		expect(otherProject.reasons.join(" ")).toContain("belongs to");
	});

	test("concurrent OMP sessions share one runtime per project, separate runtimes per project, bounded by maxProcesses", async () => {
		const h = start({ prompts: { slow: [{ sleep: 300 }, chunk("ok"), endTurn] } });
		const a = tempDir().path;
		const b = tempDir().path;
		const config = testConfig({ maxProcesses: 2 });
		const [s1, s2, s3] = await Promise.all([h.manager.prepare("o1", a, undefined, config), h.manager.prepare("o2", a, undefined, config), h.manager.prepare("o3", b, undefined, config)]);
		expect(s1.session.runtime).toBe(s2.session.runtime);
		expect(s3.session.runtime).not.toBe(s1.session.runtime);
		const results = await Promise.all([
			h.manager.runTurn(s1.session, text("slow"), "a", new RecordingSink(), denyAll, undefined, config),
			h.manager.runTurn(s2.session, text("slow"), "b", new RecordingSink(), denyAll, undefined, config),
			h.manager.runTurn(s3.session, text("slow"), "c", new RecordingSink(), denyAll, undefined, config),
		]);
		expect(results.map(r => r.outcome)).toEqual(["completed", "completed", "completed"]);
		// A third project evicts the least recently used idle runtime instead of exceeding the bound.
		const c = tempDir().path;
		await h.manager.prepare("o4", c, undefined, config);
		expect(h.manager.runtimes.length).toBe(2);
		// Same session, overlapping turns are refused.
		const busyTurn = h.manager.runTurn(s3.session, text("slow"), "d", new RecordingSink(), denyAll, undefined, config);
		const overlap = await h.manager.runTurn(s3.session, text("slow"), "e", new RecordingSink(), denyAll, undefined, config).catch(e => e);
		expect(overlap.kind).toBe("busy");
		await busyTurn.catch(() => {});
	});

	test("a re-run of an input whose turn ran tools is refused before any session is opened or replaced", async () => {
		const h = start({
			prompts: {
				one: [
					{ update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "rm x", kind: "execute", status: "pending" } },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
					chunk("Removed."),
					endTurn,
				],
			},
		});
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		const first = await h.manager.runTurn(session, text("one"), "k1", new RecordingSink(), denyAll, undefined, config);
		expect(first.sawTools).toBe(true);
		// A turn without tools may be re-sent (e.g. OMP regenerating a reply).
		await h.manager.runTurn(session, text("two"), "k2", new RecordingSink(), denyAll, undefined, config);
		h.manager.assertNotDelivered("omp-1", "k2");
		// OMP /retry: same input, reply removed, so the branch no longer matches the live session.
		expect(() => h.manager.assertNotDelivered("omp-1", "k1")).toThrow("already ran tools");
		expect(h.manager.session("omp-1")).toBe(session);
		// Even if a caller skipped the check, runTurn on a replacement session refuses too.
		const replaced = await h.manager.prepare("omp-1", cwd, undefined, config);
		const error = await h.manager.runTurn(replaced.session, text("one"), "k1", new RecordingSink(), denyAll, undefined, config).catch(e => e);
		expect(error.kind).toBe("replay-refused");
	});

	test("a session whose configured mode was not confirmed is dropped, never reused unconfigured", async () => {
		const h = start();
		const cwd = tempDir().path;
		await h.manager.refreshRoster(cwd, testConfig());
		const config = testConfig({ mode: "turbo" });
		expect((await h.manager.prepare("omp-1", cwd, undefined, config).catch(e => e)).kind).toBe("rpc");
		expect(h.manager.session("omp-1")).toBeUndefined();
		expect((await h.manager.prepare("omp-1", cwd, undefined, config).catch(e => e)).kind).toBe("rpc");
	});

	test("a conversation held by another OMP session (fork/clone) is forked, not shared", async () => {
		const h = start();
		const cwd = tempDir().path;
		const config = testConfig();
		const a = await h.manager.prepare("omp-a", cwd, undefined, config);
		const turn = await h.manager.runTurn(a.session, text("one"), "k1", new RecordingSink(), denyAll, undefined, config);
		const b = await h.manager.prepare("omp-b", cwd, turn.payload, config);
		expect(b.session.agySessionId).not.toBe(a.session.agySessionId);
		expect(b.session.origin).toBe("fork");
		expect(b.reasons.join(" ")).toContain("another OMP session uses it");
		// A still receives its own events.
		const sink = new RecordingSink();
		await h.manager.runTurn(a.session, text("two"), "k2", sink, denyAll, undefined, config);
		expect(sink.output).toBe("OK.");
	});

	test("session/list results from other projects are not attachable", async () => {
		const cwd = tempDir().path;
		const h = start({ sessions: [{ sessionId: "mine", cwd }, { sessionId: "theirs", cwd: "/elsewhere" }] });
		const config = testConfig();
		const attached = await h.manager.attach("omp-1", cwd, "mine", config);
		expect(attached.attached).toBe(true);
		const error = await h.manager.attach("omp-2", cwd, "theirs", config).catch(e => e);
		expect(error.message).toContain("belongs to /elsewhere");
	});

	test("shutdown stops every runtime process", async () => {
		const h = start();
		const { session } = await h.manager.prepare("omp-1", tempDir().path, undefined, testConfig());
		const pid = session.runtime.pid;
		expect(pidAlive(pid)).toBe(true);
		await h.manager.shutdownAll();
		expect(pidAlive(pid)).toBe(false);
		expect(h.manager.runtimes.length).toBe(0);
	});
});

describe("diagnostics", () => {
	test("the protocol log records traffic with prompts, tool arguments and secrets redacted", async () => {
		const logDir = tempDir();
		const sink = new JsonlDiagnosticSink(logDir.path, ["protocol"]);
		const h = start(
			{
				prompts: {
					secret: [
						{ update: { sessionUpdate: "tool_call", toolCallId: "t", title: "curl -H 'Authorization: Bearer ya29.abcdefghijklmnop'", status: "pending", rawInput: { cmd: "cat ~/.ssh/id_rsa" } } },
						chunk("token ya29.qwertyuiopasdfghjkl"),
						endTurn,
					],
				},
			},
			sink,
		);
		const cwd = tempDir().path;
		const config = testConfig();
		const { session } = await h.manager.prepare("omp-1", cwd, undefined, config);
		await h.manager.runTurn(session, text("my secret prompt"), "k", new RecordingSink(), denyAll, undefined, config);
		const log = readFileSync(join(sink.path), "utf8");
		expect(log).toContain('"method":"session/prompt"');
		expect(log).not.toContain("my secret prompt");
		expect(log).not.toContain("id_rsa");
		expect(log).not.toContain("ya29.");
		logDir.cleanup();
	});
});
