import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { runPrediction } from "../../src/runtime/prediction.ts";
import { tempDir, testConfig } from "../helpers.ts";

const scratch: Array<{ cleanup(): void }> = [];
afterEach(() => { for (const d of scratch.splice(0)) d.cleanup(); });
const id = "11111111-2222-4333-8444-555555555555";

function prediction(scenario: string) {
	const dir = tempDir();
	scratch.push(dir);
	const record = join(dir.path, "calls.jsonl");
	const abort = new AbortController();
	const start = () => runPrediction({
		command: [process.execPath, join(import.meta.dir, "../fixtures/prediction-cli.ts"), record, scenario],
		model: "neon-low", config: testConfig({ dangerouslySkipPermissions: true }), prompt: "private history",
		isMainSession: candidate => scenario === "main" && candidate === id, signal: abort.signal,
	});
	return { start, abort, record, dir: dir.path, log: () => readFileSync(record, "utf8") };
}

describe("isolated headless composer prediction", () => {
	test("one suggestion and its usage, with only the scratch conversation removed", async () => {
		const p = prediction("normal");
		expect(await p.start()).toMatchObject({ text: "Run the tests", usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 10 } });
		const rows = p.log().trim().split("\n").map(line => JSON.parse(line));
		expect(rows.slice(1)).toEqual([{ prompt: "private history" }, { cleanup: ["conversations", "clean", "--yes", id] }]);
		expect(existsSync(rows[0].cwd)).toBe(false);
	});

	for (const scenario of ["permissive", "wrong-model", "wrong-workspace", "bad-id", "main"]) {
		test(`never sends history on ${scenario} init`, async () => {
			const p = prediction(scenario);
			await expect(p.start()).rejects.toMatchObject({ kind: "protocol" });
			expect(p.log()).not.toContain("private history");
			if (scenario === "main" || scenario === "wrong-workspace" || scenario === "bad-id") expect(p.log()).not.toContain("cleanup");
		});
	}

	test("an unrelated result ID cannot select the conversation to remove", async () => {
		const p = prediction("different-id");
		await expect(p.start()).rejects.toMatchObject({ kind: "protocol" });
		expect(p.log()).toContain(id);
		expect(p.log()).not.toContain("aaaaaaaa-aaaa");
	});

	test("suppresses a tool attempt rather than offering its response", async () => {
		expect((await prediction("tool").start()).text).toBe("NO_PREDICTION");
	});

	test("typing during a prediction cancels the child and still cleans its conversation", async () => {
		const p = prediction("abort");
		const watcher = watch(p.dir, () => {
			if (existsSync(p.record) && p.log().includes("private history")) p.abort.abort();
		});
		try {
			await expect(p.start()).rejects.toMatchObject({ kind: "cancelled" });
			expect(p.log()).toContain(id);
		} finally {
			watcher.close();
		}
	});
});
