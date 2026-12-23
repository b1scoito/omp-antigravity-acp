/**
 * OMP replies end-to-end against the mock ACP agent: one Antigravity turn continued across replies
 * (background waits shown as OMP jobs, OMP live steering).
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Context, LiveSteering, Message, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgyConfig } from "../../src/config/schema.ts";
import { INTERRUPTED_TURN } from "../../src/omp/input.ts";
import { createStreamSimple, steerReply } from "../../src/omp/provider.ts";
import { isAgyPayload } from "../../src/sessions/manager.ts";
import { type Harness, harness, tempDir, testConfig } from "../helpers.ts";

const open: Harness[] = [];
afterEach(async () => {
	for (const h of open.splice(0)) await h.cleanup();
});

const MARKER = Symbol("executed");
const MODEL = { id: "gemini-4-neon", name: "Gemini 4 Neon", provider: "agy", api: "omp-antigravity-acp", reasoning: false } as unknown as Model<Api>;
const chunk = (text: string, messageId: string) => ({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId } });
const endTurn = { respond: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } };

interface Job {
	id: string;
	label: string;
	result: Promise<string>;
	cancelled: boolean;
}

interface Reply {
	message: AssistantMessage;
	results: ToolResultMessage[];
}

type Setup = { h: Harness; cwd: string; jobs: Job[]; branch: unknown[]; record: string; ctx: ExtensionContext; config: AgyConfig; sink: { push(event: AssistantMessageEvent): void } };

async function setup(prompts: Record<string, unknown[]>, timeouts: Partial<AgyConfig["timeouts"]> = {}, branch: unknown[] = []): Promise<Setup> {
	const record = join(tempDir().path, "inbound.jsonl");
	const h = harness({ recordPath: record, prompts });
	open.push(h);
	const cwd = tempDir().path;
	const config = testConfig({}, timeouts);
	await h.manager.refreshRoster(cwd, config);
	const jobs: Job[] = [];
	const ctx = {
		cwd,
		ui: { setWorkingMessage() {}, notify() {} },
		hasPendingMessages: () => false,
		sessionManager: { getBranch: () => branch.map(entry => (typeof entry === "function" ? entry(cwd) : entry)), getAdditionalDirectories: () => [] },
		startAsyncJob(label: string, run: (job: { jobId: string; signal: AbortSignal; isShutdown(): boolean; reportProgress(): Promise<void> }) => Promise<string>) {
			const id = `job-${jobs.length + 1}`;
			const abort = new AbortController();
			const job: Job = { id, label, result: run({ jobId: id, signal: abort.signal, isShutdown: () => false, reportProgress: async () => {} }), cancelled: false };
			(job as Job & { abort: AbortController }).abort = abort;
			jobs.push(job);
			return id;
		},
		cancelAsyncJob(id: string) {
			const job = jobs.find(j => j.id === id) as (Job & { abort: AbortController }) | undefined;
			if (!job) return false;
			job.cancelled = true;
			job.abort.abort();
			return true;
		},
	} as unknown as ExtensionContext;
	return { h, cwd, jobs, branch, record, ctx, config, sink: { push() {} } };
}

/** Runs streamSimple with a recording stream and resolves at its terminal event. */
function runReply(
	deps: Setup,
	messages: Message[],
	liveSteering?: LiveSteering,
	cursorExecHandlers?: unknown,
	signal?: AbortSignal,
): Promise<Reply> {
	const { promise, resolve } = Promise.withResolvers<Reply>();
	const results: ToolResultMessage[] = [];
	deps.sink.push = event => {
		if (event.type === "done") resolve({ message: event.message, results });
		else if (event.type === "error") resolve({ message: event.error, results });
	};
	// One provider for the whole session, like OMP's registration (re-created per reply here on purpose).
	const streamSimple = createStreamSimple({
		manager: deps.h.manager,
		roster: deps.h.roster,
		loadConfig: () => deps.config,
		contextFor: () => deps.ctx,
		bindRequest: () => deps.ctx,
		recordInterruption: (_id, data) => deps.branch.push({ type: "custom", customType: INTERRUPTED_TURN, data }),
		createStream: () => ({ push: (event: AssistantMessageEvent) => deps.sink.push(event) }) as unknown as AssistantMessageEventStream,
		imagesSupported: () => false,
		executedMarker: MARKER,
		login: async () => "",
	});
	streamSimple(MODEL, { messages, tools: [{ name: "todo", description: "Manage tasks", parameters: { type: "object" } }] } as Context, {
		sessionId: "omp-1",
		cwd: deps.cwd,
		cursorOnToolResult: (result: ToolResultMessage) => results.push(result),
		cursorExecHandlers,
		signal,
		...(liveSteering ? { liveSteering } : {}),
	} as never);
	return promise;
}

const user = (text: string, timestamp = Date.now()): UserMessage => ({ role: "user", content: text, timestamp });
const textOf = (message: AssistantMessage) => message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
const prompts = (record: string) =>
	readFileSync(record, "utf8")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as { method?: string })
		.filter(message => message.method === "session/prompt").length;

describe("native MCP round trips", () => {
	test("normal prompts carry the active tool context separately; slash commands stay literal", async () => {
		const deps = await setup({ "review the list": [chunk("Ready", "a"), endTurn], "/compact": [chunk("Done", "b"), endTurn] });
		Object.assign(deps.ctx, { agent: { kind: "main" } });
		deps.config.ompTools = ["todo", "bash"];
		const first = user("review the list", 1);
		const one = await runReply(deps, [first]);
		await runReply(deps, [first, one.message, user("/compact", 2)]);
		const requests = readFileSync(deps.record, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
			method: string; params: { prompt: { type: string; resource?: { text: string }; text?: string }[] };
		}).filter(m => m.method === "session/prompt");
		const prompt = requests[0]?.params.prompt;
		expect(prompt?.[0]?.resource?.text).toContain("omp_todo");
		expect(prompt?.[0]?.resource?.text).not.toContain("omp_bash");
		expect(prompt?.[1]).toEqual({ type: "text", text: "review the list" });
		expect(requests[1]?.params.prompt).toEqual([{ type: "text", text: "/compact" }]);
	});

	const request = { mcp: { id: "acp-1", name: "omp_todo", arguments: { op: "view" } } };
	const start = async () => {
		const deps = await setup({ "show list": [request, endTurn] });
		Object.assign(deps.ctx, { agent: { kind: "main" } });
		deps.config.ompTools = ["todo"];
		const first = user("show list");
		const one = await runReply(deps, [first]);
		expect(one.message.stopReason).toBe("toolUse");
		const call = one.message.content.find(b => b.type === "toolCall");
		if (!call) throw new Error("No OMP tool request");
		expect(call.name).toBe("todo");
		expect(call.arguments).toEqual({ op: "view" });
		expect(Reflect.has(call, MARKER)).toBe(false);
		expect(one.results).toEqual([]);
		const result: ToolResultMessage = { role: "toolResult", toolName: call.name, toolCallId: call.id, content: [{ type: "text", text: "List denied" }], isError: true, timestamp: Date.now() };
		return { deps, first, one, result };
	};

	test("only OMP executes the call; denial returns through the original pending MCP request", async () => {
		const { deps, first, one, result } = await start();
		const two = await runReply(deps, [first, one.message, result]);
		expect(textOf(two.message)).toBe("error: List denied");
		expect(two.results).toEqual([]);
		expect(prompts(deps.record)).toBe(1);
	});

	test("a native batch returns each result to the right call, including a denial, in request order", async () => {
		const calls = [
			{ name: "todo", arguments: { op: "view", i: "Checking plan" } },
			{ name: "todo", arguments: { op: "append", items: ["Test"], i: "Adding test task" } },
		];
		const deps = await setup({ "check tasks": [{ mcp: { id: "batch", name: "omp_batch", arguments: { calls } } }, endTurn] });
		Object.assign(deps.ctx, { agent: { kind: "main" } });
		deps.config.ompTools = ["todo"];
		const first = user("check tasks");
		const one = await runReply(deps, [first]);
		const tools = one.message.content.filter(b => b.type === "toolCall");
		expect(one.message.stopReason).toBe("toolUse");
		expect(tools.map(t => [t.name, t.intent])).toEqual([["todo", "Checking plan"], ["todo", "Adding test task"]]);
		const results = tools.map((t, i): ToolResultMessage => ({
			role: "toolResult", toolCallId: t.id, toolName: t.name, timestamp: 5 + i, isError: i === 1,
			content: [{ type: "text", text: i === 1 ? "denied" : "existing list" }],
		}));
		const two = await runReply(deps, [first, one.message, ...results.reverse()]);
		expect(textOf(two.message)).toBe("ok: 1. todo: ok existing list 2. todo: error denied");
		expect(prompts(deps.record)).toBe(1);
	});

	test("a different call's result never answers an outstanding request", async () => {
		const { deps, first, one, result } = await start();
		const two = await runReply(deps, [first, one.message, { ...result, toolCallId: "unrelated" }]);
		expect(two.message.errorMessage).toContain("mismatched OMP tool result");
		expect(prompts(deps.record)).toBe(1);
	});
});

describe("OMP task workers", () => {
	const init = {
		type: "session_init", agent: "m1", context: "Use the blue fixture.", tools: ["read", "bash", "edit", "write"],
		systemPrompt: ["Private system instruction"],
	};

	test("shared context accompanies the assignment once; a cold follow-up uses OMP's reply relay", async () => {
		const deps = await setup({ assignment: [chunk("BLUE", "a"), endTurn], "check again": [chunk("GREEN", "b"), endTurn] }, {}, [init]);
		Object.assign(deps.ctx, { agent: { kind: "sub", name: "m1" } });
		const first = user("assignment", 1);
		const one = await runReply(deps, [first]);
		expect(textOf(one.message)).toBe("BLUE");
		deps.h.manager.release("omp-1");
		const wake = '<irc>\nIncoming IRC message from agent `Main`:\n\ncheck again\n\nIf response expected, reply via `write` (`path: "agent://Main"`, `content: "…"`), when available; otherwise what you `yield` or say last this turn is delivered to `Main` when you stop.\n</irc>';
		const two = await runReply(deps, [first, one.message, user(wake, 2)]);
		expect(textOf(two.message)).toBe("GREEN");
		const inbound = readFileSync(deps.record, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
			method: string; params: { sessionId: string; prompt: { type: string; text: string }[] };
		});
		const sent = inbound.filter(m => m.method === "session/prompt").map(m => m.params);
		expect(sent[0]?.prompt.map(part => part.text)).toEqual([expect.stringContaining(init.context), "assignment"]);
		expect(sent[1]?.sessionId).toBe(sent[0]?.sessionId);
		expect(sent[1]?.prompt).toEqual([{ type: "text", text: expect.stringContaining("check again") }]);
		expect(JSON.stringify(sent[1])).not.toContain(init.context);
		expect(JSON.stringify(sent)).not.toContain("agent://");
		expect(JSON.stringify(sent)).not.toContain("Private system instruction");
	});

	test("restricted and structured workers fail before opening an Antigravity conversation", async () => {
		const branch = [init];
		const deps = await setup({}, {}, branch);
		Object.assign(deps.ctx, { agent: { kind: "sub" } });
		for (const restriction of [
			{ readOnly: true }, { tools: ["read"] }, { restrictToolNames: true }, { mcpServers: [] },
			{ agent: "reviewer" }, { outputSchema: { type: "object" } },
		]) {
			branch.push({ ...init, ...restriction });
			const reply = await runReply(deps, [user("restricted task")]);
			expect(reply.message.stopReason).toBe("error");
			expect(reply.message.errorMessage).toContain("Antigravity");
			branch.pop();
		}
		expect(deps.h.manager.sessions).toHaveLength(0);
		expect(prompts(deps.record)).toBe(0);
	});

	test("Task sees one start and the matching failure, not a second edit or execution", async () => {
		const call = { update: { sessionUpdate: "tool_call", toolCallId: "build", kind: "execute", status: "in_progress", rawInput: { CommandLine: "make", toolSummary: "Building" } } };
		const end = { update: { sessionUpdate: "tool_call_update", toolCallId: "build", status: "failed", rawOutput: { exit_code: 1, output: "failed" } } };
		const deps = await setup({ "build now": [call, end, end, chunk("Failed.", "done"), endTurn] }, {}, [{ ...init, agent: "task" }]);
		Object.assign(deps.ctx, { agent: { kind: "sub", name: "task" } });
		const frames: unknown[] = [];
		const out = await runReply(deps, [user("build now")], undefined, {
			options: { emitEvent: (event: unknown) => frames.push(event) },
			editSettled: () => frames.push("unexpected edit"),
		});
		expect(frames).toEqual([
			expect.objectContaining({ type: "tool_execution_start", toolCallId: "build", toolName: "bash", intent: "Building", args: expect.objectContaining({ command: "make" }) }),
			expect.objectContaining({ type: "tool_execution_end", toolCallId: "build", toolName: "bash", isError: true }),
		]);
		expect(out.results.map(r => r.toolCallId)).toEqual(["build"]);
		const callBlock = out.message.content.find(b => b.type === "toolCall");
		expect(callBlock && Reflect.get(callBlock, MARKER)).toBe(true);
	});
});

describe("replies across one Antigravity turn", () => {
	test("a command killed after steering settles its original card without a second bash call", async () => {
		const start = { update: { sessionUpdate: "tool_call", toolCallId: "compare", kind: "execute", title: "compare", status: "in_progress", rawInput: { CommandLine: "compare" } } };
		const kill = { update: { sessionUpdate: "tool_call", toolCallId: "stop", name: "manage_task", status: "completed", rawInput: { Action: "kill", TaskId: "conv/task-28" } } };
		const end = { update: { sessionUpdate: "tool_call_update", toolCallId: "compare", status: "failed", rawOutput: { exit_code: -1, output: "Command was terminated by signal or canceled." } } };
		const deps = await setup({
			"compare files": [start, { sleep: 2_000 }, endTurn],
			"how is it going": [kill, end, end, chunk("Stopped.", "last"), endTurn],
		});
		const frames: unknown[] = [];
		const bridge = { options: { emitEvent: (event: unknown) => frames.push(event) } };
		const first = user("compare files", 1);
		const pending = runReply(deps, [first], undefined, bridge);
		const push = deps.sink.push;
		deps.sink.push = event => {
			push(event);
			if (event.type === "toolcall_end") queueMicrotask(() => steerReply(deps.h.manager, "omp-1", [{ type: "text", text: "how is it going" }]));
		};
		const one = await pending;
		expect(one.results).toMatchObject([{ toolCallId: "compare", details: { async: { state: "running", jobId: "job-1" } } }]);
		const two = await runReply(deps, [first, one.message, ...one.results, user("how is it going", 2)], undefined, bridge);
		expect(two.results).toMatchObject([{ toolCallId: "stop", toolName: "manage_task" }]);
		expect(two.message.content.filter(block => block.type === "toolCall").map(block => block.name)).toEqual(["manage_task"]);
		expect(frames).toMatchObject([
			{ type: "tool_execution_start", toolName: "bash", toolCallId: "compare", args: { command: "compare" } },
			{ type: "tool_execution_end", toolName: "bash", toolCallId: "compare", result: { details: { async: { state: "running" } } } },
			{ type: "tool_execution_start", toolName: "manage_task", toolCallId: "stop" },
			{ type: "tool_execution_end", toolName: "manage_task", toolCallId: "stop" },
			{ type: "tool_execution_update", toolName: "bash", toolCallId: "compare", partialResult: { isError: true, details: { exitCode: -1, async: { state: "cancelled", jobId: "job-1" } } } },
		]);
		expect(prompts(deps.record)).toBe(2);
	});
	test("short plans advance the original OMP list in place, including the saved cards", async () => {
		const phases = [
			{ name: "Build", tasks: Array.from({ length: 16 }, (_, i) => ({ content: `Stage ${i}`, status: i < 15 ? "completed" : "pending" })) },
			{ name: "Release", tasks: [{ content: "Publish", status: "pending" }] },
		];
		const branch = [{ type: "custom", customType: "user_todo_edit", data: { phases } }];
		const step = (id: string, title: string) => ({ update: {
			sessionUpdate: "tool_call", name: "update_steps", title: "Run update_steps", kind: "other", toolCallId: id,
			status: "completed", rawInput: { steps: [{ title, status: "done" }] },
		} });
		const deps = await setup({ "continue work": [step("a", "Ship everything"), step("b", "Stage 15"), step("c", "Publish"), endTurn] }, {}, branch);
		const writes: string[][] = [];
		const settled: string[] = [];
		const bridge = {
			todoSync: (snapshot: { todos: { content: string; status: string }[] }) => writes.push(snapshot.todos.filter(t => t.status === "completed").map(t => t.content)),
			editSettled: (result: ToolResultMessage) => settled.push(result.toolCallId),
		};
		const out = await runReply(deps, [user("continue work")], undefined, bridge);
		const inbound = readFileSync(deps.record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { method: string; params: { prompt: { text: string }[] } });
		const prompt = inbound.find(m => m.method === "session/prompt")?.params.prompt;
		expect(prompt?.[0]?.text).toContain("Stage 15");
		expect(prompt?.[0]?.text).not.toContain("Stage 14");
		expect(prompt?.at(-1)?.text).toBe("continue work");
		expect(settled).toEqual(["a"]);
		expect(writes.map(tasks => tasks.length)).toEqual([16, 17]);
		expect(out.results[0]?.details).toMatchObject({ op: "view", phases });
		expect(out.results[2]?.details).toEqual({
			op: "view", storage: "session",
			phases: phases.map(phase => ({ ...phase, tasks: phase.tasks.map(t => ({ ...t, status: "completed" })) })),
		});
	});
	test("waiting on background work ends the reply, shows the work as an OMP job, and the job wakes the reply that continues the turn", async () => {
		const deps = await setup(
			{
				"watch ci": [
					chunk("Started the watcher.", "step-1"),
					{ update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "gh run watch", kind: "execute", status: "in_progress", rawInput: { CommandLine: "gh run watch" } } },
					{ sleep: 600 },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "CI green" } }] } },
					chunk("CI passed.", "step-3"),
					endTurn,
				],
			},
			{ backgroundAfterMs: 150 },
		);
		const first = user("watch ci", 1);
		const frames: unknown[] = [];
		const bridge = { options: { emitEvent: (event: unknown) => frames.push(event) } };
		const one = await runReply(deps, [first], undefined, bridge);
		expect(one.message.stopReason).toBe("stop");
		expect(textOf(one.message)).toBe("Started the watcher.");
		expect(one.results).toMatchObject([{ toolCallId: "t1", isError: false, details: { async: { state: "running", jobId: "job-1" } } }]);
		expect(isAgyPayload(one.message.providerPayload)).toBe(true);
		expect(deps.jobs.map(job => job.label)).toEqual(["gh run watch"]);
		// The job finishes with Antigravity's call: its result wakes OMP.
		expect(await deps.jobs[0]?.result).toContain("CI green");
		expect(deps.jobs[0]?.cancelled).toBe(false);

		const notice = user("<system-notice>\nBackground job job-1 has completed.\nResume your work using the result below.\n\ngh run watch finished.\n</system-notice>", 2);
		const two = await runReply(deps, [first, one.message, ...one.results, notice]);
		expect(two.message.stopReason).toBe("stop");
		expect(textOf(two.message)).toBe("CI passed.");
		expect(two.results).toEqual([]);
		expect(frames.at(-1)).toMatchObject({
			type: "tool_execution_update", toolCallId: "t1", toolName: "bash",
			partialResult: { content: [{ text: "CI green" }], details: { async: { state: "completed", jobId: "job-1" } } },
		});
		// The wake-up notice never reaches Antigravity: still one prompt.
		expect(prompts(deps.record)).toBe(1);
	});

	test("a wake-up before Antigravity has anything new keeps the reply open instead of ending it empty", async () => {
		const deps = await setup(
			{
				"watch ci": [
					chunk("Started the watcher.", "step-1"),
					{ update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "gh run watch", kind: "execute", status: "in_progress", rawInput: { CommandLine: "gh run watch" } } },
					{ sleep: 900 },
					{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "CI green" } }] } },
					chunk("CI passed.", "step-3"),
					endTurn,
				],
			},
			{ backgroundAfterMs: 150 },
		);
		const first = user("watch ci", 1);
		const one = await runReply(deps, [first]);
		expect(textOf(one.message)).toBe("Started the watcher.");
		// OMP calls again while the watcher still runs and Antigravity has been quiet for longer than
		// `backgroundAfterMs` (e.g. another job's notice): nothing to show yet, so the reply waits.
		const notice = user("<system-notice>\nBackground job job-9 has completed.\n</system-notice>", 2);
		const two = await runReply(deps, [first, one.message, ...one.results, notice]);
		expect(textOf(two.message)).toBe("CI passed.");
		expect(two.results).toMatchObject([{ toolCallId: "t1:end" }]);
		expect(prompts(deps.record)).toBe(1);
	});

	test("steering before the reply shows anything ends the reply at its first output, never empty", async () => {
		const deps = await setup({
			"long task": [{ sleep: 300 }, chunk("Working on it.", "step-1"), { sleep: 2_000 }, chunk("Should not appear.", "step-1"), endTurn],
			"use tabs": [chunk("Switched to tabs.", "step-3"), endTurn],
		});
		const first = user("long task", 1);
		const pending = runReply(deps, [first]);
		for (let i = 0; i < 250 && !deps.h.manager.session("omp-1")?.turn; i++) await Bun.sleep(10);
		expect(steerReply(deps.h.manager, "omp-1", [{ type: "text", text: "use tabs" }])).toBe(true);
		const one = await pending;
		expect(textOf(one.message)).toBe("Working on it.");
		const two = await runReply(deps, [first, one.message, user("use tabs", 2)]);
		expect(textOf(two.message)).toBe("Switched to tabs.");
		expect(prompts(deps.record)).toBe(2);
	});

	test("steering a reply that shows nothing goes in once OMP has the message queued, however long Antigravity stays quiet", async () => {
		const deps = await setup({
			"long task": [{ sleep: 60_000 }, chunk("Much later.", "step-1"), endTurn],
			"use tabs": [chunk("Switched to tabs.", "step-3"), endTurn],
		});
		let queued = false;
		deps.ctx.hasPendingMessages = () => queued;
		const first = user("long task", 1);
		const pending = runReply(deps, [first]);
		for (let i = 0; i < 250 && !deps.h.manager.session("omp-1")?.turn; i++) await Bun.sleep(10);
		expect(steerReply(deps.h.manager, "omp-1", [{ type: "text", text: "use tabs" }])).toBe(true);
		queued = true;
		const one = await pending;
		expect(one.message.stopReason).toBe("stop");
		expect(textOf(one.message)).toBe("");
		expect(isAgyPayload(one.message.providerPayload)).toBe(true);
		queued = false;
		const two = await runReply(deps, [first, one.message, user("use tabs", 2)]);
		expect(textOf(two.message)).toBe("Switched to tabs.");
		// Sent once, while the turn ran.
		expect(prompts(deps.record)).toBe(2);
	});

	test("OMP live steering ends the reply where the user steered; the steering's own reply continues the turn", async () => {
		const deps = await setup({
			"long task": [chunk("Working on it.", "step-1"), { sleep: 2_000 }, chunk("Should not appear.", "step-1"), endTurn],
			"use tabs": [chunk("Switched to tabs.", "step-3"), endTurn],
		});
		let steered = false;
		let accepted = false;
		const steerMessage = user("use tabs", 2);
		const steering: LiveSteering = {
			wait: async signal => {
				if (steered) return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
				await Bun.sleep(100);
			},
			claim: async () => {
				if (steered) return undefined;
				steered = true;
				return { messages: [steerMessage], accept: () => (accepted = true), reject: () => {} };
			},
		};
		const first = user("long task", 1);
		const one = await runReply(deps, [first], steering);
		expect(accepted).toBe(true);
		expect(one.message.stopReason).toBe("stop");
		expect(textOf(one.message)).toBe("Working on it.");
		const payload: unknown = one.message.providerPayload;
		expect(isAgyPayload(payload) ? payload.messageId : undefined).toBe("step-1");

		const two = await runReply(deps, [first, one.message, steerMessage]);
		expect(textOf(two.message)).toBe("Switched to tabs.");
		// The steering was sent once, while the turn ran.
		expect(prompts(deps.record)).toBe(2);
	});

	test("a message typed while a reply streams goes into the running turn and ends the reply there", async () => {
		const deps = await setup({
			"long task": [chunk("Working on it.", "step-1"), { sleep: 2_000 }, chunk("Should not appear.", "step-1"), endTurn],
			"use tabs": [chunk("Switched to tabs.", "step-3"), endTurn],
		});
		const first = user("long task", 1);
		const pending = runReply(deps, [first]);
		// Nothing to steer before the reply streams; then the typed text goes straight in.
		expect(steerReply(deps.h.manager, "omp-2", [{ type: "text", text: "use tabs" }])).toBe(false);
		// Typed once Antigravity has started answering.
		for (let i = 0; i < 250 && !deps.h.manager.session("omp-1")?.turn?.lastMessageId; i++) await Bun.sleep(20);
		const steered = steerReply(deps.h.manager, "omp-1", [{ type: "text", text: "use tabs" }]);
		expect(steered).toBe(true);
		const one = await pending;
		expect(textOf(one.message)).toBe("Working on it.");
		// OMP delivers the queued message wrapped in its steering notice: recognised, not sent again.
		const queued = user("<system-notice>\nUser interjection during work: priority; supersedes conflicting prior instructions.\n</system-notice>\nuse tabs", 2);
		const two = await runReply(deps, [first, one.message, queued]);
		expect(textOf(two.message)).toBe("Switched to tabs.");
		expect(prompts(deps.record)).toBe(2);
	});

	test("Esc during a new conversation's first reply keeps that conversation; history is handed over once", async () => {
		const deps = await setup({
			"long task": [chunk("Working on it.", "step-1"), { waitForCancel: true }],
			"go on": [chunk("Continuing.", "step-3"), endTurn],
		});
		// The branch still names an older Antigravity conversation that can no longer be continued.
		const older = {
			role: "assistant", content: [{ type: "text", text: "Earlier answer." }], provider: "agy", api: "x", model: "m", stopReason: "stop", timestamp: 2,
			providerPayload: { type: "ompAntigravityAcp", v: 1, sessionId: "gone", cwd: deps.cwd, digest: "old", turns: 3, history: true },
		} as unknown as AssistantMessage;
		const before = [user("earlier question", 1), older, user("long task", 3)];
		const esc = new AbortController();
		const partial = Promise.withResolvers<AssistantMessage>();
		const pending = runReply(deps, before, undefined, undefined, esc.signal);
		const push = deps.sink.push;
		deps.sink.push = event => {
			// OMP keeps a copy of the streaming partial; it does not wait for the provider's own ending.
			if (event.type === "text_delta") partial.resolve(event.partial);
			push(event);
		};
		const live = await partial.promise;
		const aborted: AssistantMessage = { ...live, providerPayload: undefined, stopReason: "aborted" };
		esc.abort();
		await pending;
		const id = deps.h.manager.session("omp-1")?.agySessionId;
		expect(deps.branch).toMatchObject([{ data: { timestamp: aborted.timestamp, payload: { sessionId: id, messageId: "step-1" } } }]);
		await deps.h.manager.shutdownAll();

		const next = await runReply(deps, [...before, aborted, user("go on", 5)]);
		expect(textOf(next.message)).toBe("Continuing.");
		const sent = readFileSync(deps.record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { method?: string; params?: { sessionId?: string; prompt?: unknown } }).filter(m => m.method === "session/prompt");
		expect(sent.map(m => m.params?.sessionId)).toEqual([id, id]);
		expect(sent.map(m => JSON.stringify(m.params?.prompt).includes("earlier question"))).toEqual([true, false]);
	});

	test("a session imported from Antigravity continues that conversation instead of handing its transcript over", async () => {
		const deps = await setup({}, {}, [(cwd: string) => ({ type: "custom", customType: "foreign_session_import", data: { source: "agy", sourceId: "mock-imported", sourceCwd: cwd } })]);
		const earlier = user("what did we do before?", 1);
		const reply: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "We refactored." }], api: "antigravity-acp", provider: "antigravity-cli", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 };
		const next = user("continue", 3);
		const out = await runReply(deps, [earlier, reply, next]);
		expect(textOf(out.message)).toBe("OK.");
		const inbound = readFileSync(deps.record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { method?: string; params?: { sessionId?: string; prompt?: Array<{ type?: string; text?: string }> } });
		expect(inbound.find(m => m.method === "session/resume")?.params?.sessionId).toBe("mock-imported");
		// Only the new message, into the imported conversation: Antigravity already has the rest.
		const prompt = inbound.find(m => m.method === "session/prompt")?.params;
		expect(prompt?.sessionId).toBe("mock-imported");
		expect(prompt?.prompt).toEqual([{ type: "text", text: "continue" }]);
	});
});
