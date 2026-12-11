import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type McpSourceOptions, ompMcpServers } from "../../src/omp/mcp.ts";

let root: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "omp-mcp-"));
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, JSON.stringify(value));
}

function load(overrides: Partial<McpSourceOptions> = {}) {
	return ompMcpServers({
		cwd,
		agentDir,
		http: true,
		platform: "darwin",
		env: {},
		runCommand: async () => undefined,
		...overrides,
	});
}

describe("ompMcpServers", () => {
	test("first definition wins across project and user files, in precedence order", async () => {
		writeJson(join(cwd, ".omp", "mcp.json"), { mcpServers: { shared: { command: "project" } } });
		writeJson(join(agentDir, "mcp.json"), {
			mcpServers: { shared: { command: "user" }, userOnly: { url: "https://u.example" } },
		});
		writeJson(join(cwd, ".mcp.json"), { mcpServers: { shared: { command: "fallback" }, late: { command: "l" } } });
		const result = await load();
		expect(result.servers).toEqual([
			{ name: "shared", command: "project", args: [], env: [] },
			{ type: "http", name: "userOnly", url: "https://u.example", headers: [] },
			{ name: "late", command: "l", args: [], env: [] },
		]);
		expect(result.skipped).toEqual([]);
	});

	test("disabledServers beats enabledServers and enabled:true; enabledServers re-enables enabled:false", async () => {
		writeJson(join(cwd, ".omp", "mcp.json"), {
			mcpServers: {
				gone: { command: "g", enabled: true },
				revived: { command: "r", enabled: false },
				off: { command: "o", enabled: false },
			},
		});
		writeJson(join(agentDir, ".mcp.json"), { disabledServers: ["gone"], enabledServers: ["gone", "revived"] });
		const result = await load();
		expect(result.servers.map((server) => server.name)).toEqual(["revived"]);
		expect(result.skipped).toEqual([]);
	});

	test("project files cannot supply disabledServers", async () => {
		writeJson(join(cwd, ".omp", "mcp.json"), { disabledServers: ["a"], mcpServers: { a: { command: "a" } } });
		expect((await load()).servers.map((server) => server.name)).toEqual(["a"]);
	});

	test("platforms filter skips silently", async () => {
		writeJson(join(cwd, "mcp.json"), {
			mcpServers: { mac: { command: "m", platforms: ["darwin"] }, win: { command: "w", platforms: ["win32"] } },
		});
		const result = await load();
		expect(result.servers.map((server) => server.name)).toEqual(["mac"]);
		expect(result.skipped).toEqual([]);
	});

	test("expands ${VAR} and ${VAR:-default}, leaving unresolved placeholders literal", async () => {
		writeJson(join(cwd, "mcp.json"), {
			mcpServers: {
				s: { command: "${BIN:-node}", args: ["${HOME}/x", "${MISSING}"], env: { K: "${TOKEN}" } },
				h: { url: "${BASE:-https://d.example}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
			},
		});
		const result = await load({ env: { HOME: "/h", TOKEN: "t0k" } });
		expect(result.servers).toEqual([
			{ name: "s", command: "node", args: ["/h/x", "${MISSING}"], env: [{ name: "K", value: "t0k" }] },
			{ type: "http", name: "h", url: "https://d.example/mcp", headers: [{ name: "Authorization", value: "Bearer t0k" }] },
		]);
	});

	test("resolves !command values via runCommand and omits entries that resolve to undefined", async () => {
		writeJson(join(cwd, "mcp.json"), {
			mcpServers: {
				s: { command: "s", env: { A: "!get a", B: "!fail", C: "plain" } },
				h: { url: "https://h.example", headers: { Authorization: "!get token", X: "!fail" } },
			},
		});
		const calls: Array<[string, string]> = [];
		const result = await load({
			runCommand: async (command, dir) => {
				calls.push([command, dir]);
				return command.startsWith("get ") ? `v-${command.slice(4)}` : undefined;
			},
		});
		expect(result.servers).toEqual([
			{
				name: "s",
				command: "s",
				args: [],
				env: [
					{ name: "A", value: "v-a" },
					{ name: "C", value: "plain" },
				],
			},
			{ type: "http", name: "h", url: "https://h.example", headers: [{ name: "Authorization", value: "v-token" }] },
		]);
		expect(calls.every(([, dir]) => dir === cwd)).toBe(true);
		expect(calls.map(([command]) => command).sort()).toEqual(["fail", "fail", "get a", "get token"]);
	});

	test("a value naming a set, non-empty env variable uses that variable", async () => {
		writeJson(join(cwd, "mcp.json"), {
			mcpServers: { s: { command: "s", env: { GH: "GH_TOKEN", EMPTY: "EMPTY_VAR", LIT: "NOT_SET" } } },
		});
		const result = await load({ env: { GH_TOKEN: "secret", EMPTY_VAR: "" } });
		expect(result.servers).toEqual([
			{
				name: "s",
				command: "s",
				args: [],
				env: [
					{ name: "GH", value: "secret" },
					{ name: "EMPTY", value: "EMPTY_VAR" },
					{ name: "LIT", value: "NOT_SET" },
				],
			},
		]);
	});

	test("reports each skip reason", async () => {
		writeJson(join(cwd, "mcp.json"), {
			mcpServers: {
				both: { command: "c", url: "https://x" },
				sse: { type: "sse", url: "https://x" },
				authed: { url: "https://x", auth: { type: "oauth" } },
				oauthed: { command: "c", oauth: { clientId: "id" } },
				withCwd: { command: "c", cwd: "/somewhere" },
				noCommand: { type: "stdio" },
				noUrl: { type: "http" },
				empty: {},
			},
		});
		const result = await load();
		expect(result.servers).toEqual([]);
		expect(result.skipped).toEqual([
			{ name: "both", reason: "both command and url are set" },
			{ name: "sse", reason: "Antigravity accepts only stdio and http MCP servers" },
			{ name: "authed", reason: "uses OMP-managed sign-in; its credentials stay in OMP" },
			{ name: "oauthed", reason: "uses OMP-managed sign-in; its credentials stay in OMP" },
			{ name: "withCwd", reason: "sets cwd, which ACP cannot pass to Antigravity" },
			{ name: "noCommand", reason: "invalid server config" },
			{ name: "noUrl", reason: "invalid server config" },
			{ name: "empty", reason: "invalid server config" },
		]);
	});

	test("skips http servers when the runtime lacks http support", async () => {
		writeJson(join(cwd, "mcp.json"), { mcpServers: { h: { url: "https://x" }, s: { command: "s" } } });
		const result = await load({ http: false });
		expect(result.servers.map((server) => server.name)).toEqual(["s"]);
		expect(result.skipped).toEqual([{ name: "h", reason: "this Antigravity runtime does not accept http MCP servers" }]);
	});

	test("reports invalid config files and keeps reading the rest", async () => {
		const broken = join(cwd, ".omp", "mcp.json");
		writeFileSync(broken, "{ not json");
		const badShape = join(agentDir, "mcp.json");
		writeJson(badShape, { mcpServers: ["nope"] });
		writeJson(join(cwd, "mcp.json"), { mcpServers: { ok: { command: "ok" } } });
		const result = await load();
		expect(result.servers.map((server) => server.name)).toEqual(["ok"]);
		expect(result.skipped).toEqual([
			{ name: broken, reason: "invalid MCP config file" },
			{ name: badShape, reason: "invalid MCP config file" },
		]);
	});
});
