import { describe, expect, jest, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Context, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgyError } from "../../src/acp/errors.ts";
import { Flag } from "@oh-my-pi/pi-ai/error";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { answerPrompt, askUser } from "../../src/omp/ask.ts";
import { buildHandoff, composerPrompt, extractInput, historyBefore, INTERRUPTED_TURN, unseenMessages } from "../../src/omp/input.ts";
import { askResult, editPreview, toOmpToolResult } from "../../src/omp/tools.ts";
import { liveBridge } from "../../src/omp/live-settle.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { RequestPermissionRequest } from "../../src/acp/types.ts";
import { type ApprovalSettings, decideApproval } from "../../src/omp/approval-policy.ts";
import { createPermissionAsker, describeRequest } from "../../src/omp/permissions.ts";
import { bindRequest, type ExtensionState, sessionIdOf } from "../../src/omp/state.ts";
import { MessageWriter } from "../../src/omp/writer.ts";
import type { AgyPayload } from "../../src/sessions/manager.ts";
import type { ToolEvent } from "../../src/sessions/turn.ts";
import { PLUGIN_VERSION } from "../../src/version.ts";

const payload = (digest: string): AgyPayload => ({ type: "ompAntigravityAcp", v: 1, sessionId: "agy-1", cwd: "/p", digest, turns: 1 });

function user(content: Message extends infer M ? (M extends { role: "user"; content: infer C } ? C : never) : never, timestamp = 1, synthetic = false): Message {
	return { role: "user", content, timestamp, ...(synthetic ? { synthetic } : {}) } as Message;
}

function assistant(text: string, providerPayload?: AgyPayload, provider = "agy"): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "x",
		provider,
		model: "m",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
		...(providerPayload ? { providerPayload: providerPayload as unknown as AssistantMessage["providerPayload"] } : {}),
	} as Message;
}

const ctx = (messages: Message[]): Context => ({ messages });

const texts = (messages: Message[]) => messages.map(m => (m.role === "toolResult" ? `result:${m.toolName}` : typeof m.content === "string" ? m.content : m.content.map(p => (p.type === "text" ? p.text : p.type)).join("")));

describe("composer predictions", () => {
	const side = { sessionId: "parent:side:123", parentSessionId: "parent", minimizeEffort: true };
	const request: Message = { role: "user", attribution: "agent", content: [{ type: "text", text: "<composer-prediction>\nPredict or return NO_PREDICTION\n</composer-prediction>" }], timestamp: 5 };

	test("only the isolated composer envelope qualifies, never /btw, titles or a user's own message", () => {
		const answer = assistant("Ready.");
		expect(composerPrompt([answer, request], { ...side, sessionId: "parent" })).toBeUndefined();
		expect(composerPrompt([answer, request], { ...side, parentSessionId: "other" })).toBeUndefined();
		expect(composerPrompt([answer, request], { ...side, sessionId: "parent:side:conversation:topic" })).toBeUndefined();
		expect(composerPrompt([answer, { ...request, content: "<title-request>Title</title-request>" }], side)).toBeUndefined();
		expect(composerPrompt([answer, { ...request, attribution: "user" }], side)).toBeUndefined();
	});

	test("quotes visible dialogue without thoughts, commands, tool output, secrets or agent messages", () => {
		const reply = assistant("Ready.") as AssistantMessage;
		reply.content.unshift({ type: "thinking", thinking: "hidden thought" }, { type: "toolCall", name: "bash", id: "b", arguments: { command: "hidden command" } });
		const prompt = composerPrompt([
			user("Review sk-abcdefghijklmnopqrstu"),
			reply,
			{ role: "toolResult", toolName: "bash", toolCallId: "b", isError: false, content: [{ type: "text", text: "hidden result" }], timestamp: 3 },
			{ role: "developer", content: "hidden instructions", timestamp: 4 },
			{ ...request, content: "hidden relay" },
			request,
		], side);
		expect(prompt).toContain("Review <redacted:secret>");
		expect(prompt).toContain("Ready.");
		expect(prompt).not.toContain("hidden");
		expect(prompt).not.toContain("abcdefghijklmnopqrstu");
	});
});

describe("extractInput", () => {
	test("sends the trailing input without OMP's date/cwd reminder; OMP follow-ups are forwarded", () => {
		const input = extractInput(
			ctx([
				user("old question"),
				assistant("old answer", payload("d1")),
				user([
					{ type: "text", text: "<system-reminder>\nToday: 2026-12-11; cwd '/p'.\n</system-reminder>" },
					{ type: "text", text: "Reply with OK." },
				]),
				user("Continue.", 3, true),
				{ role: "developer", content: "<system-reminder>3 todos remain</system-reminder>", timestamp: 4 } as Message,
				// OMP's plan workflow for its own tools: Antigravity's plan mode has its own.
				{ role: "developer", content: "<critical>\nPlan mode active.\n- Working tree read-only", timestamp: 5 } as Message,
				user("<system-reminder>\nPlan mode turn ended without a required tool call.\n</system-reminder>", 6),
			]),
			true,
		);
		expect(input.blocks).toEqual([
			{ type: "text", text: "Reply with OK." },
			{ type: "text", text: "Continue." },
			{ type: "text", text: "<system-reminder>3 todos remain</system-reminder>" },
		]);
		expect(input.payload?.digest).toBe("d1");
		expect(input.start).toBe(2);
		expect(input.since).toBe(2);
	});

	test("images pass through when the runtime accepts them, otherwise fail clearly", () => {
		const message = user([
			{ type: "text", text: "look" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);
		expect(extractInput(ctx([message]), true).blocks).toEqual([
			{ type: "text", text: "look" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);
		expect(() => extractInput(ctx([message]), false)).toThrow("does not accept images");
	});

	test("OMP's steering envelope is removed, the user's text kept", () => {
		const steer = "<system-notice>\nUser interjection during work: priority; supersedes conflicting prior instructions. Re-read; ensure current work reflects user intent.\n</system-notice>\nuse tabs, not spaces";
		expect(extractInput(ctx([user(steer)]), true).blocks).toEqual([{ type: "text", text: "use tabs, not spaces" }]);
	});

	test("a context without new input is refused (no replay)", () => {
		const error = (() => {
			try {
				extractInput(ctx([user("a"), assistant("done", payload("d"))]), true);
			} catch (e) {
				return e;
			}
		})();
		expect(error).toBeInstanceOf(AgyError);
		expect((error as AgyError).kind).toBe("replay-refused");
	});

	test("an omitted empty Esc reply does not resend the old request or revive a different branch", () => {
		const checkpoint = { type: "custom", customType: INTERRUPTED_TURN, data: { timestamp: 4, inputTimestamp: 3, payload: payload("interrupted") } };
		const previous = assistant("answer", payload("older"));
		const messages = [previous, user("already sent", 3), user("continue", 5)];
		const input = extractInput(ctx(messages), true, false, () => [checkpoint]);
		expect(input.blocks).toEqual([{ type: "text", text: "continue" }]);
		expect(input.payload?.digest).toBe("interrupted");
		const unrelated = extractInput(ctx([previous, user("different", 7), user("continue", 8)]), true, false, () => [checkpoint]);
		expect(unrelated.payload?.digest).toBe("older");
		expect(unrelated.blocks).toEqual([{ type: "text", text: "different" }, { type: "text", text: "continue" }]);
	});

	test("the input key is stable for the same messages and differs for new ones", () => {
		const a = extractInput(ctx([user("x", 10)]), true).key;
		expect(extractInput(ctx([user("x", 10)]), true).key).toBe(a);
		expect(extractInput(ctx([user("x", 11)]), true).key).not.toBe(a);
	});
});

describe("history handoff", () => {
	const toolResult = (toolName: string): ToolResultMessage => ({ role: "toolResult", toolCallId: "c", toolName, content: [{ type: "text", text: "out" }], isError: false, timestamp: 5 });

	test("unseen messages: other models' exchanges since the last Antigravity turn, not Antigravity's own", () => {
		const messages: Message[] = [
			user("a"),
			assistant("agy", payload("d1")),
			user("b"),
			assistant("claude", undefined, "anthropic"),
			toolResult("bash"),
			user("c"),
			{ ...assistant("partial"), stopReason: "aborted" } as Message,
			toolResult("read"),
			user("d"),
			{ ...assistant("sign-in failed"), stopReason: "error" } as Message,
			user("now"),
		];
		const input = extractInput(ctx(messages), true);
		expect(texts(unseenMessages(messages, input.since, input.start))).toEqual(["b", "claude", "result:bash", "d", "sign-in failed"]);
	});

	test("renders a history block, newest kept, compaction summary unwrapped, harness text dropped", () => {
		const summary = { ...user("Prior model work/tool state available.\nMUST build on prior work.\n\n<summary>\nBuilt the parser.\n</summary>"), attribution: "agent" } as Message;
		const block = buildHandoff([
			summary,
			user("fix the bug"),
			{ ...assistant("looking", undefined, "anthropic"), content: [{ type: "text", text: "looking" }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "ls" } }] } as Message,
			toolResult("bash"),
			user("Continue.", 6, true),
			{ role: "developer", content: "harness", timestamp: 7 } as Message,
		]);
		const text = block?.type === "text" ? block.text : "";
		expect(text.startsWith("<conversation_history>")).toBe(true);
		expect(text).toContain("### Summary of the earlier conversation\nBuilt the parser.");
		expect(text).toContain("### User\nfix the bug");
		expect(text).toContain('[tool call bash] {"command":"ls"}');
		expect(text).toContain("[tool result bash] out");
		expect(text).not.toContain("Continue.");
		expect(text).not.toContain("harness");
		expect(buildHandoff([user("Continue.", 1, true)])).toBeUndefined();
	});

	test("history before a conversation: what preceded its first turn on the branch", () => {
		const other = (id: string): AgyPayload => ({ ...payload("d"), sessionId: id });
		const messages: Message[] = [
			user("old work"),
			assistant("claude", undefined, "anthropic"),
			user("first agy prompt"),
			assistant("agy 1", other("agy-1")),
			user("now"),
		];
		expect(texts(historyBefore(messages, 4, "agy-1"))).toEqual(["old work", "claude"]);
		// Not on this branch (e.g. attached): the whole branch before the new input.
		expect(texts(historyBefore(messages, 4, "agy-2"))).toEqual(["old work", "claude", "first agy prompt", "agy 1"]);
	});

	test("over budget, the oldest messages are omitted with a marker", () => {
		const big = "x".repeat(10_000);
		const block = buildHandoff(Array.from({ length: 30 }, (_, i) => user(`${i}:${big}`, i)));
		const text = block?.type === "text" ? block.text : "";
		expect(text).toContain("earlier message(s) omitted]");
		expect(text).toContain("29:");
		expect(text).not.toContain("\n0:");
		expect(text.length).toBeLessThan(140_000);
	});
});

describe("approval policy (OMP settings decide Antigravity requests)", () => {
	const request = (kind: string, paths: string[] = []): RequestPermissionRequest => ({
		sessionId: "s",
		toolCall: { toolCallId: "t", kind, title: "x", locations: paths.map(path => ({ path })) },
		options: [
			{ optionId: "allow", name: "Allow", kind: "allow_once" },
			{ optionId: "deny", name: "Deny", kind: "reject_once" },
		],
	});
	const config = (over: Partial<ApprovalSettings> = {}): ApprovalSettings => ({ mode: "yolo", policies: {}, restrictedFolders: [], bashPatterns: false, ...over });

	test("modes allow up to their tier and ask above it", () => {
		expect(decideApproval(request("execute"), "/p", config())).toBe("allow");
		expect(decideApproval(request("edit"), "/p", config({ mode: "write" }))).toBe("allow");
		expect(decideApproval(request("execute"), "/p", config({ mode: "write" }))).toBe("prompt");
		expect(decideApproval(request("read"), "/p", config({ mode: "always-ask" }))).toBe("allow");
		expect(decideApproval(request("edit"), "/p", config({ mode: "always-ask" }))).toBe("prompt");
		expect(decideApproval(request("execute"), "/p", undefined)).toBe("prompt");
	});

	test("per-tool policies, restricted folders and bash patterns are honoured", () => {
		expect(decideApproval(request("execute"), "/p", config({ policies: { bash: "deny" } }))).toBe("deny");
		expect(decideApproval(request("execute"), "/p", config({ policies: { bash: "prompt" } }))).toBe("prompt");
		expect(decideApproval(request("execute"), "/p", config({ mode: "always-ask", policies: { bash: "allow" } }))).toBe("allow");
		// A restricted folder outranks mode and allow policies, but not deny.
		expect(decideApproval(request("edit", ["secrets/a"]), "/p", config({ restrictedFolders: ["/p/secrets"], policies: { edit: "allow" } }))).toBe("prompt");
		expect(decideApproval(request("execute"), "/p/secrets", config({ restrictedFolders: ["/p/secrets"] }))).toBe("prompt");
		expect(decideApproval(request("edit", ["/p/secretsx"]), "/p", config({ restrictedFolders: ["/p/secrets"] }))).toBe("allow");
		expect(decideApproval(request("execute"), "/p", config({ bashPatterns: true }))).toBe("prompt");
	});

	test("an allowed request is answered once without UI; a prompt without UI is cancelled", async () => {
		const signal = new AbortController().signal;
		const allowing = createPermissionAsker(() => undefined, "/p", () => config());
		expect(await allowing(request("execute"), signal)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
		const denying = createPermissionAsker(() => undefined, "/p", () => config({ policies: { bash: "deny" } }));
		expect(await denying(request("execute"), signal)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
		const asking = createPermissionAsker(() => undefined, "/p", () => config({ mode: "always-ask" }));
		expect(await asking(request("execute"), signal)).toEqual({ outcome: { outcome: "cancelled" } });
	});
});

describe("permissions", () => {
	test("an OMP MCP approval names the tool and displays the actual request, not a bash placeholder", () => {
		const result = describeRequest({
			sessionId: "s", options: [],
			toolCall: { toolCallId: "m", name: "call_mcp_tool", kind: "execute", rawInput: {
				ServerName: "omp_native", ToolName: "omp_read", Arguments: { path: "marker.txt" },
			} },
		});
		expect(result.title).toBe("OMP MCP: omp_read");
		expect(result.details).toContain("marker.txt");
	});
	test("permission descriptions use the tool's own fields only", () => {
		const { title, details } = describeRequest({
			sessionId: "s",
			toolCall: { toolCallId: "t", kind: "execute", title: "echo hi > f", rawInput: { CommandLine: "echo hi > f", Nested: { secret: 1 } }, locations: [{ path: "/p/f", line: 3 }] },
			options: [],
		});
		expect(title).toBe("Bash: echo hi > f");
		expect(details).toBe("CommandLine: echo hi > f\npath: /p/f:3");
	});
});

describe("MessageWriter", () => {
	const MARKER = Symbol("executed");
	function writer(options: { toolRendering?: "native" | "hidden"; marker?: symbol | undefined } = {}) {
		const events: AssistantMessageEvent[] = [];
		const results: ToolResultMessage[] = [];
		const w = new MessageWriter({ id: "gemini-4-neon", provider: "agy", api: "omp-antigravity-acp" }, { push: e => events.push(e) }, {
			toolRendering: options.toolRendering ?? "native",
			executedMarker: "marker" in options ? options.marker : MARKER,
			onToolResult: r => results.push(r),
			onStatus: () => {},
		});
		return { w, events, results };
	}

	test("prices usage at the model's list price across the turns of a reply", () => {
		const cost = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
		const w = new MessageWriter({ id: "gemini-4-neon", provider: "agy", api: "omp-antigravity-acp", cost }, { push: () => {} }, { toolRendering: "native", executedMarker: MARKER, onToolResult: () => {}, onStatus: () => {} });
		w.addUsage({ inputTokens: 600_000, outputTokens: 100_000, cachedReadTokens: 1_000_000 }, undefined);
		w.addUsage({ inputTokens: 400_000, outputTokens: 0 }, undefined);
		expect(w.output.usage.cost).toEqual({ input: 3, output: 1.5, cacheRead: 0.15, cacheWrite: 0, total: 4.65 });
	});

	test("emits start, ordered blocks, and exactly one terminal event", () => {
		const { w, events } = writer();
		w.thinking("plan", "step-1");
		w.text("Hello", "step-1");
		w.text(" world", "step-2");
		w.addUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 3, thoughtTokens: 2 }, { used: 18, size: 100 });
		w.finish(payload("d"));
		w.text("late", "x");
		expect(events.map(e => e.type)).toEqual(["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_delta", "text_end", "done"]);
		const message = w.output;
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "plan" },
			{ type: "text", text: "Hello\n\n world" },
		]);
		expect(message.usage).toMatchObject({ input: 10, output: 5, cacheRead: 3, reasoningTokens: 2, contextTokens: 18, totalTokens: 18 });
		expect(message.stopReason).toBe("stop");
		expect((message.providerPayload as unknown as AgyPayload).digest).toBe("d");
	});

	test("text Antigravity pauses after ends its block before another block follows", () => {
		jest.useFakeTimers();
		try {
			const { w, events } = writer();
			w.text("Waiting for it", "m1");
			jest.advanceTimersByTime(1_000);
			w.text(" to finish.", "m1");
			jest.advanceTimersByTime(2_000);
			expect(events.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_delta"]);
			jest.advanceTimersByTime(1_000);
			expect(events.slice(4).map(e => e.type)).toEqual(["text_end", "thinking_start", "thinking_delta", "thinking_end"]);
			expect(events[4]).toMatchObject({ content: "Waiting for it to finish." });
			w.text("\n\nDone", "m2");
			w.finish(undefined);
			expect(w.output.content).toEqual([
				{ type: "text", text: "Waiting for it to finish." },
				{ type: "thinking", thinking: "" },
				{ type: "text", text: "Done" },
			]);
		} finally {
			jest.useRealTimers();
		}
	});

	test("Antigravity tool calls become executed OMP tool calls with their results", () => {
		const { w, events, results } = writer();
		w.text("Running", "m1");
		w.tool({ id: "c1", phase: "start", title: "echo hi", kind: "execute", name: "run_command", status: "in_progress", rawInput: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 }, paths: [] });
		w.tool({ id: "c2", phase: "start", title: "Read a.ts", kind: "read", status: "in_progress", rawInput: { AbsolutePath: "/p/a.ts" }, paths: ["/p/a.ts"] });
		w.tool({ id: "c3", phase: "start", title: "search", kind: "search", name: "grep_search", status: "in_progress", rawInput: { Query: "x" }, paths: [] });
		w.tool({ id: "c1", phase: "end", title: "echo hi", kind: "execute", status: "completed", output: "Command exited with code 0.\n\nCommand output:\nhi", rawOutput: { output: "hi\n", exit_code: 0 }, paths: [] });
		w.tool({ id: "c2", phase: "end", title: "Read a.ts", kind: "read", status: "failed", paths: [] });
		w.finish(undefined);
		const calls = w.output.content.filter(b => b.type === "toolCall");
		expect(calls.map(c => (c.type === "toolCall" ? [c.id, c.name, c.arguments] : []))).toEqual([
			["c1", "bash", { command: "echo hi" }],
			["c2", "read", { path: "/p/a.ts" }],
			["c3", "grep_search", { Query: "x" }],
		]);
		for (const call of calls) expect((call as unknown as Record<symbol, unknown>)[MARKER]).toBe(true);
		expect(events.filter(e => e.type === "toolcall_end")).toHaveLength(3);
		expect(events.findIndex(e => e.type === "text_end")).toBeLessThan(events.findIndex(e => e.type === "toolcall_start"));
		expect(results.map(r => [r.toolCallId, r.toolName, r.isError, r.content])).toEqual([
			["c1", "bash", false, [{ type: "text", text: "hi" }]],
			["c2", "read", true, [{ type: "text", text: "Failed" }]],
			// Never reported: settled at the end of the turn so every call has a result.
			["c3", "grep_search", true, [{ type: "text", text: "Antigravity did not report a result before the turn ended." }]],
		]);
		expect(results[0]?.details).toEqual({ exitCode: 0 });
	});

	test("Antigravity's question becomes an OMP ask call; its text echo is dropped once answered natively", () => {
		const ask: ToolEvent = { id: "q", phase: "start", title: "ask", kind: "other", name: "ask_question", status: "in_progress", rawInput: { questions: [{ question: "Which?", options: ["A", "B"] }] }, paths: [] };
		const answered = writer();
		answered.w.text("Let me ask.", "m1");
		answered.w.tool(ask);
		answered.w.text("Which?\n- [1] A\n- [2] B", "m2");
		expect(answered.w.openQuestions).toEqual([{ id: "q", questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }]);
		const call = answered.w.output.content.find(b => b.type === "toolCall");
		expect(call?.type === "toolCall" ? [call.name, call.arguments] : []).toEqual(["ask", { questions: [{ id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }] }] }]);
		const [open] = answered.w.openQuestions;
		answered.w.answerQuestions(id => askResult(id, [{ question: open!.questions[0]!, answer: "B" }]));
		// The next Antigravity turn reports the same call again; it stays one call with one result.
		answered.w.tool(ask);
		answered.w.tool({ ...ask, phase: "end", status: "completed" });
		answered.w.text("Doing B.", "m3");
		answered.w.finish(undefined);
		expect(answered.w.output.content.filter(b => b.type === "text").map(b => (b.type === "text" ? b.text : ""))).toEqual(["Let me ask.", "Doing B."]);
		expect(answered.w.output.content.filter(b => b.type === "toolCall")).toHaveLength(1);
		expect(answered.results).toHaveLength(1);
		expect(answered.results[0]?.details).toEqual({ answers: [{ name: "q1", question: "Which?", answer: "B" }] });

		const unanswered = writer();
		unanswered.w.tool(ask);
		unanswered.w.text("Which? A or B", "m2");
		unanswered.w.finish(undefined);
		expect(unanswered.w.output.content.at(-1)).toEqual({ type: "text", text: "Which? A or B" });
		expect(unanswered.results.map(r => [r.toolName, r.isError])).toEqual([["ask", false]]);
	});

	test("edits become OMP edit cards: a numbered diff preview before the edit, the applied diff after", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-edit-"));
		const file = join(dir, "a.txt");
		writeFileSync(file, "alpha\nbeta\ngamma\n");
		const { w, results } = writer();
		const edits = [
			{ Target: "beta", Replacement: "BETA" },
			{ Target: "gamma", Replacement: "GAMMA" },
		];
		w.tool({ id: "e", phase: "start", title: "File a.txt", kind: "edit", name: "edit_file", status: "in_progress", rawInput: { Path: file, Edits: edits }, paths: [file] });
		w.tool({ id: "e", phase: "end", title: "File a.txt", kind: "edit", name: "edit_file", status: "completed", rawInput: { Path: file, Edits: edits }, paths: [file], diffs: [{ path: file, oldText: "alpha\nbeta\ngamma\n", newText: "alpha\nBETA\nGAMMA\n" }] });
		w.tool({ id: "n", phase: "start", title: "File b.txt", kind: "edit", name: "write_file", status: "in_progress", rawInput: { Path: join(dir, "b.txt"), Content: "hello" }, paths: [] });
		w.tool({ id: "n", phase: "end", title: "File b.txt", kind: "edit", name: "write_file", status: "completed", rawInput: { Path: join(dir, "b.txt"), Content: "hello" }, paths: [], diffs: [{ path: join(dir, "b.txt"), oldText: undefined, newText: "hello" }] });
		w.finish(undefined);
		const calls = w.output.content.flatMap(b => (b.type === "toolCall" ? [[b.name, b.arguments]] : []));
		expect(calls).toEqual([
			["edit", { path: file, previewDiff: " 1|alpha\n-2|beta\n-3|gamma\n+2|BETA\n+3|GAMMA" }],
			["write", { path: join(dir, "b.txt"), content: "hello" }],
		]);
		expect(results[0]?.details).toEqual({ diff: " 1|alpha\n-2|beta\n-3|gamma\n+2|BETA\n+3|GAMMA", path: file, firstChangedLine: 2 });
		expect(results[1]?.details).toMatchObject({ path: join(dir, "b.txt"), op: "create" });
		rmSync(dir, { recursive: true, force: true });
	});

	test("every Antigravity tool maps onto OMP's own cards", () => {
		const call = (name: string, rawInput: Record<string, unknown>, kind = "other") => {
			const { w } = writer();
			w.tool({ id: "x", phase: "start", title: name, kind, name, status: "in_progress", rawInput, paths: [] });
			const block = w.output.content.find(b => b.type === "toolCall");
			return block?.type === "toolCall" ? [block.name, block.arguments] : [];
		};
		expect(call("read_file", { Path: "/p/a.ts", StartLine: 10, EndLine: 20 }, "read")).toEqual(["read", { path: "/p/a.ts:10-20" }]);
		expect(call("read_file", { Path: "/p/a.ts", StartLine: 10 }, "read")).toEqual(["read", { path: "/p/a.ts:10-" }]);
		expect(call("search_web", { query: "bun yaml", domain: "bun.sh" })).toEqual(["web_search", { query: "bun yaml site:bun.sh" }]);
		expect(call("run_workflow", { Description: "Fan out", Script: "print(1)" })).toEqual(["eval", { cells: [{ language: "python", code: "print(1)", title: "Fan out" }] }]);
		expect(call("invoke_subagent", { TypeName: "researcher", Role: "Codebase Researcher", Prompt: "Find X", Workspace: "branch" })).toEqual([
			"task",
			{ name: "Codebase Researcher", agent: "researcher", task: "Find X", isolated: true },
		]);
		expect(call("swarm", { action: "add", name: "fix", brief: "Fix tests", tasks: ["unit", "e2e"] })).toEqual([
			"task",
			{ tasks: [{ name: "fix-1", agent: "swarm", task: "Fix tests\n\nunit" }, { name: "fix-2", agent: "swarm", task: "Fix tests\n\ne2e" }] },
		]);
		expect(call("swarm", { action: "status" })).toEqual(["swarm", { action: "status" }]);
		expect(call("swarm", { action: "kill", name: "fix-1" })).toEqual(["write", { path: "proc://fix-1/kill", content: "" }]);
		expect(call("manage_subagents", { Action: "kill", ConversationIds: ["c1"] })).toEqual(["manage_subagents", { Action: "kill", ConversationIds: ["c1"] }]);
		expect(call("manage_subagents", { Action: "list" })).toEqual(["manage_subagents", { Action: "list" }]);
		expect(call("manage_task", { Action: "kill", TaskId: "conv/task-2" })).toEqual(["manage_task", { Action: "kill", TaskId: "task-2" }]);
		expect(call("manage_task", { Action: "send_input", TaskId: "conv/task-2", Input: "y" })).toEqual(["manage_task", { Action: "send_input", TaskId: "task-2", Input: "y" }]);
		expect(call("manage_task", { Action: "list" })).toEqual(["manage_task", { Action: "list" }]);
		expect(call("schedule", { Prompt: "check CI", CronExpression: "*/5 * * * *" })).toEqual(["task", { name: "schedule", agent: "timer", task: "cron */5 * * * *: check CI" }]);
		expect(call("send_message", { Recipient: "conv-1", Message: "hi" })).toEqual(["write", { path: "agent://conv-1", content: "hi" }]);
		expect(call("define_subagent", { Name: "rev", Description: "Reviews", SystemPrompt: "Be strict." })).toEqual([
			"write",
			{ path: "agents/rev.md", content: "---\nname: rev\ndescription: Reviews\n---\n\nBe strict." },
		]);
	});

	test("management results keep Antigravity's text; searches carry their answer", () => {
		const { w, results } = writer();
		const start = (id: string, name: string, rawInput: Record<string, unknown>): ToolEvent => ({ id, phase: "start", title: name, kind: "other", name, status: "in_progress", rawInput, paths: [] });
		for (const event of [
			start("k", "manage_subagents", { Action: "kill", ConversationIds: ["c1"] }),
			start("s", "schedule", { Prompt: "check CI", DurationSeconds: 60 }),
			start("q", "search_web", { query: "bun" }),
		]) {
			w.tool(event);
			w.tool({ ...event, phase: "end", status: "completed", output: event.name === "search_web" ? "Bun is a runtime." : "" });
		}
		expect(results.map(r => [r.toolName, r.content, r.details])).toEqual([
			["manage_subagents", [], undefined],
			["task", [{ type: "text", text: "Scheduled by Antigravity." }], undefined],
			["web_search", [{ type: "text", text: "Bun is a runtime." }], { response: { provider: "antigravity", answer: "Bun is a runtime.", searchQueries: ["bun"] } }],
		]);
	});

	test("an append is shown as an edit at the end of the file", () => {
		const dir = mkdtempSync(join(tmpdir(), "agy-append-"));
		const file = join(dir, "log.txt");
		writeFileSync(file, "one\n");
		const { w } = writer();
		w.tool({ id: "a", phase: "start", title: "append", kind: "edit", name: "write_file", status: "in_progress", rawInput: { Path: file, Content: "two\n", Append: true }, paths: [] });
		const block = w.output.content.find(b => b.type === "toolCall");
		expect(block?.type === "toolCall" ? [block.name, block.arguments] : []).toEqual(["edit", { path: file, previewDiff: " 1|one\n+2|two" }]);
		rmSync(dir, { recursive: true, force: true });
	});

	test("bash preserves literal markers, exit status and duration but not overwritten progress", () => {
		const event: ToolEvent = { id: "b", title: "build", phase: "end", status: "completed", paths: [] };
		const result = (output: string) => toOmpToolResult({ ...event, output }, "bash");
		expect(result("Duration: 8s\nCommand exited with code 0.\n\nCommand output:\nbg-finished\r\n")).toMatchObject({
			content: [{ text: "bg-finished" }], details: { wallTimeMs: 8000, exitCode: 0 },
		});
		expect(result("Command exited with code 0.\n\nNo output from the command.").content).toEqual([{ type: "text", text: "(no output)" }]);
		expect(result("plain\nCommand output:\nvalue").content).toEqual([{ type: "text", text: "plain\nCommand output:\nvalue" }]);
		expect(result("Duration: 250ms\nCommand exited with code 2.\n\nCommand output:\n10%\r90%\r100%\r\nerror")).toMatchObject({
			isError: true, content: [{ text: "100%\nerror" }], details: { exitCode: 2, wallTimeMs: 250 },
		});
	});

	test("reads number source once, preserve indentation and mark partial ranges", () => {
		const read = (output: string) => toOmpToolResult({ id: "r", phase: "end", title: "read", paths: [], status: "completed", output }, "read");
		expect(read("Showing lines 5-7 of 20\n5:   code\n6: 6: literal\n7:").details).toEqual({
			kind: "file", totalLines: 20, displayContent: { startLine: 5, text: "  code\n6: literal\n" },
		});
		expect(read("Partial read (lines 5-7 of 20). Showing bytes 0-4 of 45 in this line range, truncated.\n5: abcd")).toMatchObject({
			details: { displayContent: { startLine: 5, text: "abcd" }, meta: { truncation: { outputBytes: 4, totalBytes: 45, shownRange: { start: 5, end: 5 } } } },
		});
		const malformed = "Showing lines 8-9 of 10\n8: a\n10: b";
		expect(read(malformed)).toEqual(expect.objectContaining({ content: [{ type: "text", text: malformed }] }));
		expect(read(malformed).details).toBeUndefined();
	});

	test("an edit whose target is not in the file previews the replacement on its own", () => {
		const preview = editPreview("/nonexistent/x.txt", [{ target: "old line", replacement: "new line" }]);
		expect(preview).toBe("-1|old line\n+1|new line");
	});

	test("plan steps become a todo card that never replaces OMP's own todo list", () => {
		const { w, results } = writer();
		const steps = { steps: [{ status: "done", title: "Edit a.txt" }, { status: "in_progress", title: "Create b.txt" }, { status: "pending", title: "Test" }] };
		const event: ToolEvent = { id: "s", phase: "start", title: "Run update_steps", kind: "other", name: "update_steps", status: "in_progress", rawInput: steps, paths: [] };
		w.tool(event);
		w.tool({ ...event, phase: "end", status: "completed" });
		w.finish(undefined);
		expect(w.output.content.flatMap(b => (b.type === "toolCall" ? [[b.name, b.arguments]] : []))).toEqual([["todo", { op: "start", task: "Create b.txt" }]]);
		expect(results[0]?.details).toEqual({
			op: "view",
			phases: [
				{
					name: "Antigravity plan",
					tasks: [
						{ content: "Edit a.txt", status: "completed" },
						{ content: "Create b.txt", status: "in_progress" },
						{ content: "Test", status: "pending" },
					],
				},
			],
		});
	});

	test("an ACP status check is not evidence of a task's command or completion", () => {
		const { w, results } = writer();
		w.tool({ id: "b", phase: "start", title: "sleep 8", kind: "execute", name: "run_command", status: "in_progress", rawInput: { CommandLine: "sleep 8; echo hi", Cwd: "/p", toolSummary: "Wait for build" }, paths: [] });
		const task: ToolEvent = { id: "t", phase: "start", title: "Run manage_task", kind: "other", name: "manage_task", status: "in_progress", rawInput: { Action: "status", TaskId: "conv/task-2" }, paths: [] };
		w.tool(task);
		w.tool({ ...task, phase: "end", status: "completed" });
		w.tool({ id: "b", phase: "end", title: "sleep 8", kind: "execute", status: "completed", rawOutput: { output: "hi\n", exit_code: 0 }, paths: [] });
		w.finish(undefined);
		expect(w.output.content.flatMap(b => (b.type === "toolCall" ? [[b.name, b.arguments]] : []))).toEqual([
			["bash", { command: "sleep 8; echo hi", cwd: "/p", i: "Wait for build" }],
			["manage_task", { Action: "status", TaskId: "task-2" }],
		]);
		expect(results.map(r => r.toolName)).toEqual(["manage_task", "bash"]);
		expect(results[0]?.details).toBeUndefined();
		expect(results[0]?.content).toEqual([]);
		expect(toOmpToolResult({ ...task, phase: "end", status: "completed", output: "still active" }, "manage_task").content).toMatchObject([{ text: "still active" }]);
		expect(toOmpToolResult({ ...task, phase: "end", status: "failed", output: "unknown task" }, "manage_task")).toMatchObject({ isError: true, content: [{ text: "unknown task" }] });
	});

	test("results settle their cards live through the host's provider-execution bridge; the plan becomes OMP's todo list", async () => {
		const settled: string[] = [];
		const synced: unknown[] = [];
		const bridge = {
			editSettled: (r: ToolResultMessage) => settled.push(r.toolCallId),
			todoSync: (snapshot: unknown, id: string) => synced.push([snapshot, id]),
		};
		const live = liveBridge({ loadCursorExecHandlers: async () => bridge });
		expect(liveBridge({})).toBeUndefined();
		const results: ToolResultMessage[] = [];
		const w = new MessageWriter({ id: "m", provider: "agy", api: "x" }, { push: () => {} }, {
			toolRendering: "native",
			executedMarker: MARKER,
			onToolResult: r => results.push(r),
			live,
			onStatus: () => {},
		});
		w.tool({ id: "b", phase: "start", title: "ls", kind: "execute", status: "in_progress", rawInput: { CommandLine: "ls" }, paths: [] });
		w.tool({ id: "b", phase: "end", title: "ls", kind: "execute", status: "completed", rawOutput: { output: "a\n", exit_code: 0 }, paths: [] });
		const plan = { id: "p", title: "plan", name: "update_steps", rawInput: { steps: [{ title: "Build", status: "in_progress" }, { title: "Ship", status: "pending" }] }, paths: [] };
		w.tool({ ...plan, phase: "start", status: "in_progress" });
		w.tool({ ...plan, phase: "end", status: "completed" });
		// A plan Antigravity's own validation rejected only ends its card.
		const rejected = { ...plan, id: "r", rawInput: { steps: Array.from({ length: 13 }, (_, i) => ({ title: `Step ${i}`, status: "pending" })) } };
		w.tool({ ...rejected, phase: "start", status: "in_progress" });
		w.tool({ ...rejected, phase: "end", status: "failed", output: "Too many steps" });
		expect(results.at(-1)).toMatchObject({ isError: true, content: [{ text: "Too many steps" }] });
		await Bun.sleep(0);
		expect(settled).toEqual(["b", "r"]);
		expect(synced).toEqual([[{ todos: [{ content: "Build", status: "in_progress" }, { content: "Ship", status: "pending" }], merged: false }, "p"]]);
		// Every result is still recorded for the transcript.
		expect(results.map(r => r.toolCallId)).toEqual(["b", "p", "r"]);
	});

	test("tool calls are not shown when hidden or when the host has no executed marker", () => {
		for (const options of [{ toolRendering: "hidden" as const }, { marker: undefined }]) {
			const { w, results } = writer(options);
			w.tool({ id: "t", phase: "start", title: "ls", kind: "execute", status: "pending", paths: [] });
			w.tool({ id: "t", phase: "end", title: "ls", kind: "execute", status: "completed", paths: [] });
			w.finish(undefined);
			expect(w.output.content).toEqual([]);
			expect(results).toEqual([]);
		}
	});

	test("failures surface as OMP errors without transcript text", () => {
		const failed = writer();
		failed.w.fail(new AgyError("rate-limited", "RESOURCE_EXHAUSTED"), undefined, false);
		expect(failed.w.output.stopReason).toBe("error");
		expect(failed.w.output.content).toEqual([]);
		expect(failed.w.output.errorMessage).toBe("RESOURCE_EXHAUSTED");
		expect(failed.events.at(-1)?.type).toBe("error");
		// Antigravity already retried it: OMP must not replay it on the same model.
		expect(failed.w.output.errorId).toBe(Flag.RetriesExhausted);
		const aborted = writer();
		aborted.w.fail(new AgyError("cancelled", "Cancelled by the user"), undefined, true);
		expect(aborted.w.output.stopReason).toBe("aborted");
	});
});

describe("asking Antigravity's questions", () => {
	const question = { id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }] };
	const ui = (ui: Partial<ExtensionContext["ui"]>): ExtensionContext => ({ hasUI: true, ui }) as unknown as ExtensionContext;

	test("OMP's ask dialog answers with chosen options, custom text and notes", async () => {
		const ctx = ui({
			askDialog: async () => ({ kind: "submit", results: [{ id: "q1", question: "Which?", options: ["A", "B"], multi: false, selectedOptions: ["B"], customInput: " also C ", note: "fast" }] }),
		});
		const answers = await askUser(ctx, [question], undefined);
		expect(answers?.map(a => a.answer)).toEqual(["B, also C, (fast)"]);
		expect(answerPrompt(answers ?? [])).toBe("B, also C, (fast)");
	});

	test("dismissing, chatting or having no UI leaves the question unanswered", async () => {
		expect(await askUser(ui({ askDialog: async () => undefined }), [question], undefined)).toBeUndefined();
		expect(await askUser(ui({ askDialog: async () => ({ kind: "chat" }) }), [question], undefined)).toBeUndefined();
		expect(await askUser(undefined, [question], undefined)).toBeUndefined();
	});

	test("without the ask dialog, a picker per question; several answers name their questions", async () => {
		const picks = ["A", "free text"];
		const ctx = ui({ select: async () => picks.shift(), input: async () => picks.shift() });
		const answers = await askUser(ctx, [question, { id: "q2", question: "Why?", options: [] }], undefined);
		expect(answerPrompt(answers ?? [])).toBe("Which?\nA\n\nWhy?\nfree text");
	});
});

describe("sessions whose request id is not their transcript id", () => {
	const session = (id: string, kind: "main" | "sub" = "main", continuationOf?: string) =>
		({ agent: { kind }, sessionManager: { getSessionId: () => id, getHeader: () => ({ continuationOf }) } }) as unknown as ExtensionContext;
	const stateWith = (...contexts: ExtensionContext[]) => {
		const carried: string[][] = [];
		const state = {
			contexts: new Map(contexts.map(c => [c.sessionManager.getSessionId(), c])),
			requestIds: new WeakMap(),
			apis: new Map(),
			titles: new Map(),
			modeBeforePlan: new Map(),
			manager: { carryMode: (from: string, to: string) => carried.push([from, to]) },
		} as unknown as ExtensionState;
		return { state, carried };
	};

	test("a session OMP moved to a new file is found under its old id, by later handlers too", () => {
		const moved = session("new", "main", "old");
		const { state, carried } = stateWith(session("other"), moved);
		expect(bindRequest(state, "old", false)).toBe(moved);
		// Each handler gets a fresh context object over the same session manager.
		expect(sessionIdOf(state, { ...moved } as ExtensionContext)).toBe("old");
		expect(carried).toEqual([["new", "old"]]);
	});

	test("an unknown id (/fresh) belongs to the only main session, never to a child or a guess between two", () => {
		const main = session("main");
		const child = session("child", "sub");
		expect(bindRequest(stateWith(main, child).state, "fresh", false)).toBe(main);
		expect(bindRequest(stateWith(main, child).state, "fresh", true)).toBeUndefined();
		expect(bindRequest(stateWith(main, session("second")).state, "fresh", false)).toBeUndefined();
	});
});

describe("package", () => {
	const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as {
		version: string;
		omp?: { extensions?: string[] };
		dependencies?: Record<string, string>;
		peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	};
	test("version constant matches package.json", () => {
		expect(PLUGIN_VERSION).toBe(pkg.version);
	});
	test("declares the OMP extension entry and has no runtime dependencies", () => {
		expect(pkg.omp?.extensions).toEqual(["./src/index.ts"]);
		expect(pkg.dependencies ?? {}).toEqual({});
		expect(pkg.peerDependenciesMeta?.["@oh-my-pi/pi-ai"]?.optional).toBe(true);
	});
});
