import { afterEach, describe, expect, jest, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { showWorkerReport, WorkerMonitors } from "../../src/omp/workers.ts";
import { toOmpToolResult } from "../../src/omp/tools.ts";
import { tempDir } from "../helpers.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture(ready?: Promise<void>) {
	const root = tempDir();
	const brain = realpathSync(root.path);
	const parent = randomUUID();
	const dir = join(brain, parent, ".system_generated", "subagents");
	mkdirSync(dir, { recursive: true });
	const activity = new Map<string, string>();
	const messages: AssistantMessage[] = [];
	const receipts: ToolResultMessage[] = [];
	const stopped = new Set<string>();
	const notices: string[] = [];
	const aborts: AbortController[] = [];
	const status: Array<string | undefined> = [];
	const startAgent: NonNullable<ExtensionContext["startAgent"]> = async (spec, run) => {
		const controller = new AbortController();
		aborts.push(controller);
		const id = `${spec.name}-${aborts.length}`;
		if (ready) await ready;
		void run({
			id, jobId: id, signal: controller.signal, isShutdown: () => false,
			append: batch => {
				if (controller.signal.aborted) throw new Error("Agent already parked");
				const list = Array.isArray(batch) ? batch : [batch];
				for (const message of list) {
					if (message.role === "assistant") messages.push(message);
					if (message.role === "toolResult") receipts.push(message);
				}
			},
			setActivity: text => activity.set(id, text),
		});
		return { id, jobId: id, close: async () => { stopped.add(id); controller.abort(); } };
	};
	const launch = (role: string) => {
		const id = randomUUID();
		const sub = join(brain, id, ".system_generated", "logs");
		mkdirSync(sub, { recursive: true });
		const descriptor = join(dir, `${id}.json`);
		writeFileSync(descriptor, JSON.stringify({ conversationId: id, state: "SUBAGENT_STATE_ALIVE", subagentDescriptor: { role }, spawnStepIndex: 157 }));
		return { id, descriptor, log: join(sub, "transcript.jsonl") };
	};
	launch("Previous process");
	const monitors = new WorkerMonitors({ startAgent, ui: { notify: message => notices.push(message), setStatus: (_key, text) => status.push(text) } }, parent, brain);
	cleanup.push(() => { monitors.close(); root.cleanup(); });
	return { monitors, activity, stopped, notices, aborts, status, launch, messages, receipts, parent, brain };
}

const event = { sessionUpdate: "tool_call_update", toolCallId: "invoke", name: "invoke_subagent", status: "completed" } as const;

describe("Antigravity-owned workers", () => {
	test("a trailing generic result cannot hide model usage, tool activity or the final reply", async () => {
		const f = fixture();
		const child = f.launch("Checker");
		const planner = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", model: "gemini-4-neon", created_at: "2026-12-13T19:42:52Z" };
		const step = { ...planner, step_index: 1, input_tokens: 11790, cache_read_tokens: 0, output_tokens: 1181, thinking: "PRIVATE", tool_calls: [
			{ name: "run_command", args: { CommandLine: "PRIVATE", toolSummary: "Checking build" } },
			{ name: "read_file", args: { Path: "PRIVATE" } },
		] };
		const rows = [{ step_index: 0, type: "SYSTEM_MESSAGE", content: "PRIVATE" }, step,
			{ type: "GENERIC", step_index: 2, status: "DONE", content: "PRIVATE" }].map(row => JSON.stringify(row)).join("\n") + "\n";
		writeFileSync(child.log, rows);
		f.monitors.update(event);
		await Promise.resolve();
		f.monitors.refresh();
		expect(f.messages).toHaveLength(1);
		expect(f.messages[0]).toMatchObject({
			model: "gemini-4-neon", timestamp: Date.parse(planner.created_at), usage: { input: 11790, output: 1181, totalTokens: 12971 },
			content: [{ name: "run_command", intent: "Checking build" }, { name: "read_file" }],
		});
		expect(f.messages[0]?.usage.cost.total).toBeGreaterThan(0);
		expect(Reflect.get(f.messages[0]!.content[0]!, kCursorExecResolved)).toBe(true);
		expect(f.monitors.summary()[0]).toContain("Checking build");
		const report = JSON.stringify({ ...planner, step_index: 3, input_tokens: 2816, cache_read_tokens: 11791, output_tokens: 934, content: "Build passed." });
		appendFileSync(child.log, report.slice(0, -3));
		f.monitors.refresh();
		expect(f.monitors.count).toBe(1);
		appendFileSync(child.log, report.slice(-3) + "\n");
		f.monitors.refresh();
		f.monitors.refresh();
		expect(f.stopped.size).toBe(1);
		expect(f.messages).toHaveLength(2);
		expect(f.messages[1]).toMatchObject({ content: [{ text: "Build passed." }], usage: { cacheRead: 11791, totalTokens: 15541 } });
		expect(JSON.stringify(f.messages)).not.toContain("PRIVATE");
	});

	test.each([
		"",
		"The tool's output was truncated due to being too long. See file:///PRIVATE\n\nHere is a preview with the middle of the output truncated:\n",
	])("a timestamped command receipt settles once without revealing output (%#)", async prefix => {
		const f = fixture();
		const child = f.launch("Build");
		const response = { type: "PLANNER_RESPONSE", status: "DONE", step_index: 1, tool_calls: [{ name: "run_command" }] };
		const receipt = {
			type: "GENERIC", status: "DONE", step_index: 2,
			content: `Created At: 2026-12-13T19:43:10Z\nCompleted At: 2026-12-13T19:43:11Z\n${prefix}Command exited with code 1.\n\nCommand output:\nPRIVATE`,
		};
		writeFileSync(child.log, [response, receipt].map(r => JSON.stringify(r)).join("\n"));
		f.monitors.update(event);
		await Promise.resolve();
		appendFileSync(child.log, "\n");
		f.monitors.refresh();
		const call = f.messages[0]?.content[0];
		if (call?.type !== "toolCall") throw new Error("Missing call");
		expect(f.receipts).toMatchObject([{ toolCallId: call.id, toolName: "run_command", isError: true, content: [{ text: "Command exited with code 1." }] }]);
		expect(JSON.stringify(f.receipts)).not.toContain("PRIVATE");
		expect(f.monitors.count).toBe(1);
	});

	test("an already completed child waits for its Agent Hub transcript to open", async () => {
		const ready = Promise.withResolvers<void>();
		const f = fixture(ready.promise);
		const child = f.launch("Fast");
		writeFileSync(child.log, JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", content: "Ready" }));
		f.monitors.update(event);
		expect(f.monitors.count).toBe(1);
		ready.resolve();
		await ready.promise;
		await Promise.resolve();
		f.monitors.refresh();
		expect(f.messages[0]?.content).toEqual([{ type: "text", text: "Ready" }]);
		expect(f.stopped.size).toBe(1);
	});

	test("a parked worker report is readable without registering or waking an agent", async () => {
		const f = fixture();
		const child = f.launch("Older");
		const row = { type: "PLANNER_RESPONSE", step_index: 5, status: "DONE", content: "Finished\\nsecond line" };
		const ui = {
			select: async () => `Older · ${child.id.slice(0, 8)}`,
			notify: (message: string) => f.notices.push(message),
		};
		writeFileSync(child.log, JSON.stringify({ ...row, tool_calls: [{ name: "run_command" }] }));
		await showWorkerReport(ui, f.parent, f.brain);
		expect(f.notices[0]).toContain("No final reply");
		appendFileSync(child.log, "\n" + JSON.stringify({ ...row, step_index: 7, content: "Complete. password=hidden123" }));
		await showWorkerReport(ui, f.parent, f.brain);
		expect(f.notices[1]).toContain("Complete.");
		expect(f.notices[1]).not.toContain("hidden123");
		expect(f.aborts).toEqual([]);
	});

	test("six concurrent launches are monitored once each, not confused with a stale ALIVE child or a finished tool", async () => {
		const f = fixture();
		const children = Array.from({ length: 6 }, () => f.launch("Review"));
		f.monitors.update(event);
		f.monitors.update(event);
		await Promise.resolve();
		expect(f.aborts).toHaveLength(6);
		expect(f.status.at(-1)).toContain("6");
		const first = children[0]!;
		writeFileSync(first.log, JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "not finished", tool_calls: [{ name: "read_file" }] }));
		f.monitors.refresh();
		expect([...f.activity.values()].some(text => text.includes("read_file"))).toBe(true);
		expect(f.stopped.size).toBe(0);
		writeFileSync(first.log, '{"step_index":5,');
		f.monitors.refresh();
		expect(f.monitors.count).toBe(6);
		writeFileSync(first.log, JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", content: "Final reply" }));
		f.monitors.refresh();
		expect(f.stopped.size).toBe(1);
		expect(f.monitors.count).toBe(5);
		f.monitors.close();
		expect(f.stopped.size).toBe(6);
		expect(f.status.at(-1)).toBeUndefined();
		expect(f.notices).toEqual([]);
	});

	test("stopping a monitor warns that the worker is independent and doesn't hide it from status", async () => {
		const f = fixture();
		const child = f.launch("Reviewer");
		f.monitors.update(event);
		await Promise.resolve();
		f.aborts[0]!.abort();
		expect(f.notices[0]).toContain("may still be running");
		expect(f.monitors.summary()[0]).toContain(child.id.slice(0, 8));
		writeFileSync(child.descriptor, JSON.stringify({ conversationId: child.id, state: "SUBAGENT_STATE_KILLED" }));
		f.monitors.refresh();
		expect(f.monitors.count).toBe(0);
	});

	test("temporary roster loss is not success, and a missing child never holds the session open forever", async () => {
		jest.useFakeTimers();
		try {
			const f = fixture();
			const child = f.launch("Review");
			f.monitors.update(event);
			await Promise.resolve();
			writeFileSync(child.descriptor, "{");
			f.monitors.refresh();
			expect(f.monitors.count).toBe(1);
			jest.advanceTimersByTime(31_000);
			expect(f.monitors.count).toBe(0);
			expect(f.notices).toEqual([expect.stringContaining("Lost track")]);
			expect(f.stopped.size).toBe(1);
		} finally {
			jest.useRealTimers();
		}
	});

	test("does not attach to a mismatched child or call a successful launch a finished task", () => {
		const f = fixture();
		const child = f.launch("Unrelated");
		writeFileSync(child.descriptor, JSON.stringify({ conversationId: randomUUID(), state: "SUBAGENT_STATE_ALIVE", subagentDescriptor: { role: "Unrelated" } }));
		f.monitors.update(event);
		expect(f.aborts).toEqual([]);
		const launch = { id: "a", title: "Run invoke_subagent", phase: "end", name: "invoke_subagent", status: "completed", paths: [], rawInput: { Role: "Reviewer" } } as const;
		const result = toOmpToolResult({ ...launch, paths: [] }, "task");
		expect(result.content).toMatchObject([{ text: expect.stringContaining("accepted the launch: Reviewer") }]);
		expect(toOmpToolResult({ ...launch, paths: [], status: "failed", output: "Denied" }, "task")).toMatchObject({ isError: true, content: [{ text: "Denied" }] });
	});
});
