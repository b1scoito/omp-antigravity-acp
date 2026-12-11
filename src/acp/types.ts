/**
 * Subset of the Agent Client Protocol v1 wire types this client uses.
 *
 * Source: agentclientprotocol/agent-client-protocol `schema/v1/schema.json` (protocol version 1).
 * Fields Antigravity sends outside the stable schema (legacy `models`, prompt `usage`) are typed
 * as optional and never relied on for correctness; see docs/FINDINGS.md.
 */

export const ACP_PROTOCOL_VERSION = 1;

export type JsonRpcId = number | string;

export interface Implementation {
	name: string;
	version: string;
	title?: string | null;
}

export interface ClientCapabilities {
	fs: { readTextFile: boolean; writeTextFile: boolean };
	terminal: boolean;
}

export interface InitializeRequest {
	protocolVersion: number;
	clientCapabilities: ClientCapabilities;
	clientInfo: Implementation;
}

export interface AuthMethod {
	id: string;
	name: string;
	description?: string | null;
	type?: string;
}

/** ACP `McpServer`: stdio (no `type`) or Streamable HTTP. */
export type McpServer =
	| { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
	| { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface AgentCapabilities {
	loadSession?: boolean;
	promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
	mcpCapabilities?: { http?: boolean; sse?: boolean };
	sessionCapabilities?: {
		list?: object | null;
		resume?: object | null;
		close?: object | null;
		load?: object | null;
		fork?: object | null;
		additionalDirectories?: object | null;
		[key: string]: unknown;
	};
	auth?: { logout?: object | null; status?: object | null };
	_meta?: Record<string, unknown>;
}

export interface InitializeResponse {
	protocolVersion: number;
	agentCapabilities?: AgentCapabilities;
	authMethods?: AuthMethod[];
	agentInfo?: Implementation | null;
}

export interface SessionConfigSelectOption {
	value: string;
	name: string;
	description?: string | null;
}

export interface SessionConfigSelectGroup {
	group: string;
	name: string;
	options: SessionConfigSelectOption[];
}

export type SessionConfigOption = {
	id: string;
	name: string;
	description?: string | null;
	category?: string | null;
} & (
	| { type: "select"; currentValue: string; options: Array<SessionConfigSelectOption | SessionConfigSelectGroup> }
	| { type: "boolean"; currentValue: boolean }
);

/** Removed from the stable schema (2026-06), still sent by agy 1.5.x. Diagnostic only. */
export interface LegacySessionModelState {
	currentModelId?: string;
	availableModels?: Array<{ modelId: string; name: string; description?: string | null }>;
}

export interface SessionModeState {
	currentModeId: string;
	availableModes: Array<{ id: string; name: string; description?: string | null }>;
}

export interface SessionSetupResponse {
	sessionId?: string;
	configOptions?: SessionConfigOption[] | null;
	modes?: SessionModeState | null;
	models?: LegacySessionModelState | null;
	_meta?: Record<string, unknown>;
}

export interface SessionInfo {
	sessionId: string;
	cwd: string;
	title?: string | null;
	updatedAt?: string | null;
}

export interface ListSessionsResponse {
	sessions: SessionInfo[];
	nextCursor?: string | null;
}

export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string; uri?: string | null }
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource_link"; uri: string; name: string; mimeType?: string | null }
	| { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string | null } };

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/** `usage` is not in the stable v1 PromptResponse; agy 1.5.x sends it. */
export interface PromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface PromptResponse {
	stopReason: StopReason | string;
	usage?: PromptUsage;
}

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
	| { type: "content"; content: ContentBlock }
	| { type: "diff"; path: string; oldText?: string | null; newText: string }
	| { type: "terminal"; terminalId: string };

export interface ToolCallFields {
	toolCallId: string;
	/** agy vendor field: the tool's own name (e.g. `run_command`). */
	name?: string | null;
	title?: string | null;
	kind?: string | null;
	status?: ToolCallStatus | null;
	content?: ToolCallContent[] | null;
	locations?: Array<{ path: string; line?: number | null }> | null;
	rawInput?: unknown;
	rawOutput?: unknown;
}

export type SessionUpdate =
	| { sessionUpdate: "agent_message_chunk"; content: ContentBlock; messageId?: string | null }
	| { sessionUpdate: "agent_thought_chunk"; content: ContentBlock; messageId?: string | null }
	| { sessionUpdate: "user_message_chunk"; content: ContentBlock; messageId?: string | null }
	| ({ sessionUpdate: "tool_call" } & ToolCallFields)
	| ({ sessionUpdate: "tool_call_update" } & ToolCallFields)
	| { sessionUpdate: "plan"; entries: Array<{ content: string; priority?: string; status?: string }> }
	| { sessionUpdate: "available_commands_update"; availableCommands: Array<{ name: string; description?: string }> }
	| { sessionUpdate: "current_mode_update"; currentModeId: string }
	| { sessionUpdate: "config_option_update"; configOptions: SessionConfigOption[] }
	| { sessionUpdate: "session_info_update"; title?: string | null; updatedAt?: string | null }
	| { sessionUpdate: "usage_update"; used: number; size: number; cost?: { amount: number; currency: string } | null };

export interface SessionNotification {
	sessionId: string;
	update: SessionUpdate;
}

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
	optionId: string;
	name: string;
	kind: PermissionOptionKind | string;
}

export interface RequestPermissionRequest {
	sessionId: string;
	toolCall: ToolCallFields;
	options: PermissionOption[];
}

export type RequestPermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

export interface RequestPermissionResponse {
	outcome: RequestPermissionOutcome;
}

/** JSON-RPC / ACP error codes (schema/v1 + docs/protocol/v1/error.mdx). */
export const RpcErrorCode = {
	ParseError: -32700,
	InvalidRequest: -32600,
	MethodNotFound: -32601,
	InvalidParams: -32602,
	InternalError: -32603,
	AuthRequired: -32000,
	ResourceNotFound: -32002,
	RequestCancelled: -32800,
} as const;
