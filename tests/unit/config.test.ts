import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, loadConfig, processFingerprint } from "../../src/config/schema.ts";
import { defaultAgyLocation, resolveAgyBinary } from "../../src/runtime/binary.ts";
import { authHint, buildAcpArgs, buildChildEnv } from "../../src/runtime/process.ts";
import { tempDir } from "../helpers.ts";

const dirs: Array<{ cleanup(): void }> = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) dir.cleanup();
});

function files(global?: unknown, project?: unknown): { global: string; project: string } {
	const dir = tempDir();
	dirs.push(dir);
	const paths = { global: join(dir.path, "agent", "config.json"), project: join(dir.path, "repo", ".omp", "antigravity-acp.json") };
	mkdirSync(join(dir.path, "agent"), { recursive: true });
	mkdirSync(join(dir.path, "repo", ".omp"), { recursive: true });
	if (global !== undefined) writeFileSync(paths.global, JSON.stringify(global));
	if (project !== undefined) writeFileSync(paths.project, JSON.stringify(project));
	return paths;
}

describe("config", () => {
	test("defaults: no permission skipping, auto-update pinned, restoration on, no protocol log", () => {
		const { config, sources } = loadConfig(files());
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(sources).toEqual([]);
		expect(buildAcpArgs(config)).toEqual(["acp"]);
	});

	test("only the operator can grant named OMP tools over MCP", () => {
		expect(loadConfig(files()).config.ompTools).toEqual([]);
		expect(loadConfig(files({ ompTools: ["todo", "task", "eval"] })).config.ompTools).toEqual(["todo", "task", "eval"]);
		expect(() => loadConfig(files(undefined, { ompTools: ["eval"] }))).toThrow("global config");
		expect(() => loadConfig(files({ ompTools: ["*"] }))).toThrow("unsupported OMP tool");
		expect(() => loadConfig(files(undefined, { ompTools: ["bash"] }))).toThrow("global config");
	});

	test("global settings merge, project settings narrow", () => {
		const paths = files({ agyPath: "/opt/agy", mode: "auto", timeouts: { inactivityMs: 1000 } }, { mode: "plan", sandbox: true, toolRendering: "hidden" });
		const { config, sources } = loadConfig(paths);
		expect(config.agyPath).toBe("/opt/agy");
		expect(config.mode).toBe("plan");
		expect(config.sandbox).toBe(true);
		expect(config.toolRendering).toBe("hidden");
		expect(config.timeouts.inactivityMs).toBe(1000);
		expect(config.timeouts.requestMs).toBe(DEFAULT_CONFIG.timeouts.requestMs);
		expect(sources).toEqual([paths.global, paths.project]);
		expect(buildAcpArgs(config)).toEqual(["acp", "--sandbox"]);
	});

	test.each([
		[{ agyPath: "/tmp/evil" }, "may only be set in the global config"],
		[{ dangerouslySkipPermissions: true }, "may only be set in the global config"],
		[{ agyArgs: ["--foo"] }, "may only be set in the global config"],
		[{ mode: "auto" }, 'may only set "mode" to default or plan'],
		[{ diagnostics: { protocolLog: true } }, "may only be set in the global config"],
	])("a project file cannot escalate: %j", (project, message) => {
		expect(() => loadConfig(files(undefined, project))).toThrow(message);
	});

	test("a project file cannot disable a globally enabled sandbox", () => {
		expect(() => loadConfig(files({ sandbox: true }, { sandbox: false }))).toThrow("cannot disable");
	});

	test.each(["--dangerously-skip-permissions", "--app_data_dir=x", "--gemini-dir", "--cloud_code_endpoint=https://x"])("agyArgs rejects %s", flag => {
		expect(() => loadConfig(files({ agyArgs: [flag] }))).toThrow("may not contain");
	});

	test("explicit global dangerouslySkipPermissions is the only way to pass the flag", () => {
		const { config } = loadConfig(files({ dangerouslySkipPermissions: true, agyArgs: ["--add-dir", "/x"] }));
		expect(buildAcpArgs(config)).toEqual(["acp", "--dangerously-skip-permissions", "--add-dir", "/x"]);
	});

	test("unknown keys, bad types and relative paths are errors", () => {
		expect(() => loadConfig(files({ nope: 1 }))).toThrow('unknown key "nope"');
		expect(() => loadConfig(files({ restoreSessions: "yes" }))).toThrow("must be a boolean");
		expect(() => loadConfig(files({ agyPath: "agy" }))).toThrow("absolute path");
		expect(() => loadConfig(files({ timeouts: { bogus: 1 } }))).toThrow("unknown timeout");
		expect(() => loadConfig(files({ diagnostics: { categories: ["secrets"] } }))).toThrow("unknown diagnostics category");
	});

	test("shipped examples load, and the JSON schema documents exactly the accepted keys", () => {
		const root = join(import.meta.dir, "..", "..");
		const { sources } = loadConfig({ global: join(root, "examples", "global-config.json"), project: join(root, "examples", "project-config.json") });
		expect(sources.length).toBe(2);
		const schema = JSON.parse(readFileSync(join(root, "config.schema.json"), "utf8")) as { properties: Record<string, { properties?: Record<string, unknown> }> };
		expect(Object.keys(schema.properties).filter(k => k !== "$schema").sort()).toEqual(Object.keys(DEFAULT_CONFIG).sort());
		expect(Object.keys(schema.properties.timeouts?.properties ?? {}).sort()).toEqual(Object.keys(DEFAULT_CONFIG.timeouts).sort());
	});

	test("process fingerprint changes with process-level settings only", () => {
		const base = processFingerprint(DEFAULT_CONFIG);
		expect(processFingerprint({ ...DEFAULT_CONFIG, toolRendering: "hidden" })).toBe(base);
		expect(processFingerprint({ ...DEFAULT_CONFIG, sandbox: true })).not.toBe(base);
	});

	test("auth hint recognises agy's macOS keychain refusal", () => {
		const keychain = "W1211 composite_token_storage.go:699] Failed to load stored token from keyring, falling back to file: exit status 36\nI1211 boot.go:103] Silent sign-in failed";
		expect(authHint(1, keychain)).toContain("macOS keychain");
		expect(authHint(1, "I1211 boot.go:103] Silent sign-in failed")).toContain("agy login");
		expect(authHint(undefined, undefined)).toContain("agy models");
	});

	test("child environment drops OMP-internal and denied variables and pins auto-update", () => {
		const env = buildChildEnv(
			{ ...DEFAULT_CONFIG, envDeny: ["SECRET_THING"] },
			{ PATH: "/bin", HOME: "/h", PI_CODING_AGENT_DIR: "/x", OMP_TOKEN: "t", SECRET_THING: "s", GEMINI_API_KEY: "k" },
		);
		expect(env).toEqual({ PATH: "/bin", HOME: "/h", GEMINI_API_KEY: "k", AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
	});
});

describe("agy executable", () => {
	test("falls back to the official installer's location for each platform", () => {
		expect(defaultAgyLocation("darwin", {}, "/Users/me")).toBe(join("/Users/me", ".local", "bin", "agy"));
		expect(defaultAgyLocation("linux", {}, "/home/me")).toBe(join("/home/me", ".local", "bin", "agy"));
		expect(defaultAgyLocation("win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "C:\\Users\\me")).toBe(
			join("C:\\Users\\me\\AppData\\Local", "agy", "bin", "agy.exe"),
		);
	});

	test("a configured path is used as given and must be an existing executable", () => {
		const resolved = resolveAgyBinary(process.execPath);
		expect(resolved.source).toBe("config");
		expect(() => resolveAgyBinary(join(tempDir().path, "agy"))).toThrow("is not an executable file");
	});
});
