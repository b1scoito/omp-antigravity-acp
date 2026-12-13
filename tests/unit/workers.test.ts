import { afterEach, describe, expect, jest, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { WorkerMonitors } from "../../src/omp/workers.ts";
import { toOmpToolResult } from "../../src/omp/tools.ts";
import { tempDir } from "../helpers.ts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture() {
	const root = tempDir();
	const brain = realpathSync(root.path);
	const parent = randomUUID();
	const dir = join(brain, parent, ".system_generated", "subagents");
	mkdirSync(dir, { recursive: true });
	const activity = new Map<string, string>();
	const stopped = new Set<string>();
	const notices: string[] = [];
	const aborts: AbortController[] = [];
	const status: Array<string | undefined> = [];
	const startAgent: NonNullable<ExtensionContext["startAgent"]> = async (spec, run) => {
		const controller = new AbortController();
		aborts.push(controller);
		const id = `${spec.name}-${aborts.length}`;
		void run({ id, jobId: id, signal: controller.signal, isShutdown: () => false, append: () => {}, setActivity: text => activity.set(id, text) });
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
	return { monitors, activity, stopped, notices, aborts, status, launch };
}

const event = { sessionUpdate: "tool_call_update", toolCallId: "invoke", name: "invoke_subagent", status: "completed" } as const;

describe("Antigravity-owned workers", () => {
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
