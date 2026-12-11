/**
 * Redaction for diagnostics. Secret-shaped strings are always scrubbed; prompt/response content and
 * tool arguments/outputs are replaced by size markers unless their category is explicitly enabled.
 */

import { isRecord } from "../util/guards.ts";

export type DiagnosticCategory = "protocol" | "content" | "tools" | "stderr";

export const ALL_CATEGORIES: readonly DiagnosticCategory[] = ["protocol", "content", "tools", "stderr"];

const SECRET_PATTERNS: readonly RegExp[] = [
	/\bya29\.[\w-]{10,}/g, // Google OAuth access token
	/\b1\/\/[\w-]{20,}/g, // Google OAuth refresh token
	/\bAIza[\w-]{30,}/g, // Google API key
	/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, // JWT / id_token
	/\b(?:sk|rk|pk)-[\w-]{16,}/g, // generic provider keys
	/\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
	/\bxox[abpr]-[\w-]{10,}/g, // Slack tokens
	/(\bBearer\s+)[\w.~+/-]{12,}=*/gi,
	/("?(?:access_token|refresh_token|id_token|client_secret|api[_-]?key|password|authorization)"?\s*[:=]\s*"?)[^"\s,}]{4,}/gi,
];

export function scrubSecrets(text: string): string {
	let out = text;
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern, (match, prefix: unknown) =>
			typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}<redacted:secret>` : "<redacted:secret>",
		);
	}
	return out;
}

const SENSITIVE_ENV = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|AUTH|COOKIE|SESSION)/i;

export function isSensitiveEnvName(name: string): boolean {
	return SENSITIVE_ENV.test(name);
}

function marker(kind: string, value: unknown): string {
	const size = typeof value === "string" ? value.length : JSON.stringify(value ?? null).length;
	return `<redacted:${kind} ${size}b>`;
}

function deepScrub(value: unknown): unknown {
	if (typeof value === "string") return scrubSecrets(value);
	if (Array.isArray(value)) return value.map(deepScrub);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) out[key] = deepScrub(inner);
		return out;
	}
	return value;
}

const TOOL_KEYS = ["title", "content", "locations", "rawInput", "rawOutput", "args", "name"] as const;

function redactToolCall(call: Record<string, unknown>, allow: ReadonlySet<DiagnosticCategory>): Record<string, unknown> {
	if (allow.has("tools")) return call;
	const out = { ...call };
	for (const key of TOOL_KEYS) if (key in out) out[key] = marker("tools", out[key]);
	return out;
}

function redactUpdate(update: Record<string, unknown>, allow: ReadonlySet<DiagnosticCategory>): Record<string, unknown> {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk":
			return allow.has("content") ? update : { ...update, content: marker("content", update.content) };
		case "tool_call":
		case "tool_call_update":
			return redactToolCall(update, allow);
		case "plan":
			return allow.has("content") ? update : { ...update, entries: marker("content", update.entries) };
		case "session_info_update":
			return allow.has("content") ? update : { ...update, title: marker("content", update.title) };
		default:
			return update;
	}
}

function redactMcpServer(server: unknown): unknown {
	if (!isRecord(server)) return server;
	const out = { ...server };
	for (const key of ["env", "headers"] as const) {
		const entries = out[key];
		if (Array.isArray(entries)) out[key] = entries.map(entry => (isRecord(entry) ? { name: entry.name, value: marker("secret", entry.value) } : entry));
	}
	return out;
}

/**
 * Redact one JSON-RPC payload (params or result) for the protocol log. `method` is the request method
 * for requests, notifications and correlated responses.
 */
export function redactPayload(method: string | undefined, payload: unknown, allow: ReadonlySet<DiagnosticCategory>): unknown {
	if (!isRecord(payload)) return deepScrub(payload);
	let out: Record<string, unknown> = payload;
	switch (method) {
		case "session/prompt":
			if ("prompt" in out && !allow.has("content")) out = { ...out, prompt: marker("content", out.prompt) };
			break;
		case "session/update":
			if (isRecord(out.update)) out = { ...out, update: redactUpdate(out.update, allow) };
			break;
		case "session/request_permission":
			if (isRecord(out.toolCall)) out = { ...out, toolCall: redactToolCall(out.toolCall, allow) };
			break;
		case "session/new":
		case "session/load":
		case "session/resume":
		case "session/fork":
			// Server env and headers carry the user's tokens whatever they look like: never logged.
			if (Array.isArray(out.mcpServers)) out = { ...out, mcpServers: out.mcpServers.map(redactMcpServer) };
			break;
		case "session/list":
			if (Array.isArray(out.sessions) && !allow.has("content")) {
				out = {
					...out,
					sessions: out.sessions.map(s => (isRecord(s) ? { ...s, title: marker("content", s.title) } : s)),
				};
			}
			break;
	}
	return deepScrub(out);
}
