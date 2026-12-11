import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { JsonlDiagnosticSink } from "../../src/diagnostics/logger.ts";
import { redactPayload, scrubSecrets } from "../../src/diagnostics/redact.ts";
import { tempDir } from "../helpers.ts";

describe("redaction", () => {
	test("scrubs token-shaped secrets everywhere", () => {
		const text = [
			"Authorization: Bearer ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxx",
			'{"access_token":"ya29.zzzzzzzzzzzzzzzzzz","refresh_token":"1//0gabcdefghijklmnopqrstuvwxyz"}',
			"key=AIzaSyA-1234567890abcdefghijklmnopqrstu",
			"id eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl",
			"gh ghp_abcdefghijklmnopqrstuvwxyz0123",
		].join("\n");
		const out = scrubSecrets(text);
		for (const secret of ["ya29.", "1//0g", "AIzaSy", "eyJhbGci", "ghp_abc"]) expect(out).not.toContain(secret);
		expect(out.startsWith("Authorization: <redacted:secret>")).toBe(true);
	});

	test("prompt, message, tool and title content is redacted unless enabled", () => {
		const allowProtocol = new Set(["protocol"] as const);
		const prompt = redactPayload("session/prompt", { sessionId: "s", prompt: [{ type: "text", text: "my private prompt" }] }, allowProtocol) as Record<string, unknown>;
		expect(JSON.stringify(prompt)).not.toContain("private");
		expect(prompt.sessionId).toBe("s");

		const chunk = redactPayload("session/update", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "secret answer" } } }, allowProtocol);
		expect(JSON.stringify(chunk)).not.toContain("secret answer");

		const tool = redactPayload(
			"session/request_permission",
			{ sessionId: "s", toolCall: { toolCallId: "t1", status: "pending", title: "rm -rf ~/x", rawInput: { CommandLine: "rm -rf ~/x" } }, options: [{ optionId: "allow", kind: "allow_once" }] },
			allowProtocol,
		);
		expect(JSON.stringify(tool)).not.toContain("rm -rf");
		expect(JSON.stringify(tool)).toContain("allow_once");

		const usage = redactPayload("session/update", { sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 2 } }, allowProtocol);
		expect(usage).toEqual({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 2 } });

		const allowed = redactPayload("session/prompt", { prompt: [{ type: "text", text: "visible" }] }, new Set(["protocol", "content"] as const));
		expect(JSON.stringify(allowed)).toContain("visible");
	});

	test("MCP server env and header values are never logged, whatever they look like and whatever is enabled", () => {
		const params = {
			cwd: "/p",
			mcpServers: [
				{ name: "db", command: "db-mcp", args: [], env: [{ name: "DB_PASS", value: "hunter2" }] },
				{ type: "http", name: "api", url: "https://x", headers: [{ name: "X-Key", value: "plainvalue" }] },
			],
		};
		for (const method of ["session/new", "session/resume", "session/load", "session/fork"]) {
			const logged = JSON.stringify(redactPayload(method, params, new Set(["protocol", "content", "tools", "stderr"])));
			expect(logged).not.toContain("hunter2");
			expect(logged).not.toContain("plainvalue");
			expect(logged).toContain("DB_PASS");
			expect(logged).toContain("db-mcp");
		}
	});

	test("JSONL sink writes 0600 files and never logs secrets", () => {
		const dir = tempDir();
		try {
			const sink = new JsonlDiagnosticSink(dir.path, ["protocol", "content"]);
			sink.traffic("p", { direction: "in", type: "notification", method: "session/update", bytes: 1, payload: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "token ya29.abcdefghijklmnopqrstu" } } } });
			sink.stderr("p", "ignored: stderr category disabled");
			const text = readFileSync(sink.path, "utf8");
			expect(text).toContain("<redacted:secret>");
			expect(text).not.toContain("ya29.abc");
			expect(text).not.toContain("ignored");
			// Windows has no POSIX modes (files are private through the user profile ACL).
			if (process.platform !== "win32") expect(statSync(sink.path).mode & 0o777).toBe(0o600);
			if (process.platform !== "win32") expect(statSync(dir.path).mode & 0o777).toBe(0o700);
		} finally {
			dir.cleanup();
		}
	});
});
