/**
 * Validation of inbound ACP payloads. Everything the runtime sends is untrusted: each parser keeps
 * only fields with the expected primitive types and drops the rest.
 */

import type {
	ContentBlock,
	InitializeResponse,
	LegacySessionModelState,
	ListSessionsResponse,
	PermissionOption,
	PromptResponse,
	PromptUsage,
	RequestPermissionRequest,
	SessionConfigOption,
	SessionConfigSelectGroup,
	SessionConfigSelectOption,
	SessionModeState,
	SessionNotification,
	SessionSetupResponse,
	SessionUpdate,
	ToolCallContent,
	ToolCallFields,
	ToolCallStatus,
} from "../acp/types.ts";
import { AgyError } from "../acp/errors.ts";
import { isRecord, optionalNumber, optionalString } from "../util/guards.ts";

export function parseInitialize(raw: unknown): InitializeResponse {
	if (!isRecord(raw) || typeof raw.protocolVersion !== "number") {
		throw new AgyError("protocol", "initialize returned no protocolVersion");
	}
	const result: InitializeResponse = { protocolVersion: raw.protocolVersion };
	if (isRecord(raw.agentCapabilities)) result.agentCapabilities = raw.agentCapabilities as InitializeResponse["agentCapabilities"];
	if (Array.isArray(raw.authMethods)) {
		result.authMethods = raw.authMethods.flatMap(method =>
			isRecord(method) && typeof method.id === "string" && typeof method.name === "string"
				? [{ id: method.id, name: method.name, description: optionalString(method.description) ?? null }]
				: [],
		);
	}
	if (isRecord(raw.agentInfo) && typeof raw.agentInfo.name === "string" && typeof raw.agentInfo.version === "string") {
		result.agentInfo = { name: raw.agentInfo.name, version: raw.agentInfo.version };
	}
	return result;
}

function parseSelectOption(raw: unknown): SessionConfigSelectOption | undefined {
	if (!isRecord(raw) || typeof raw.value !== "string" || raw.value.length === 0) return undefined;
	const name = typeof raw.name === "string" ? raw.name : raw.value;
	const description = optionalString(raw.description);
	return description === undefined ? { value: raw.value, name } : { value: raw.value, name, description };
}

export function parseConfigOptions(raw: unknown): SessionConfigOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: SessionConfigOption[] = [];
	for (const item of raw) {
		if (!isRecord(item) || typeof item.id !== "string") continue;
		const base = {
			id: item.id,
			name: typeof item.name === "string" ? item.name : item.id,
			category: optionalString(item.category) ?? null,
			description: optionalString(item.description) ?? null,
		};
		if (item.type === "select" && typeof item.currentValue === "string" && Array.isArray(item.options)) {
			const options: Array<SessionConfigSelectOption | SessionConfigSelectGroup> = [];
			for (const entry of item.options) {
				if (isRecord(entry) && Array.isArray(entry.options) && typeof entry.group === "string") {
					const group = entry.options.map(parseSelectOption).filter(o => o !== undefined);
					options.push({ group: entry.group, name: typeof entry.name === "string" ? entry.name : entry.group, options: group });
				} else {
					const option = parseSelectOption(entry);
					if (option) options.push(option);
				}
			}
			out.push({ ...base, type: "select", currentValue: item.currentValue, options });
		} else if (item.type === "boolean" && typeof item.currentValue === "boolean") {
			out.push({ ...base, type: "boolean", currentValue: item.currentValue });
		}
	}
	return out;
}

function parseModes(raw: unknown): SessionModeState | undefined {
	if (!isRecord(raw) || typeof raw.currentModeId !== "string" || !Array.isArray(raw.availableModes)) return undefined;
	return {
		currentModeId: raw.currentModeId,
		availableModes: raw.availableModes.flatMap(mode =>
			isRecord(mode) && typeof mode.id === "string"
				? [{ id: mode.id, name: typeof mode.name === "string" ? mode.name : mode.id, description: optionalString(mode.description) ?? null }]
				: [],
		),
	};
}

function parseLegacyModels(raw: unknown): LegacySessionModelState | undefined {
	if (!isRecord(raw)) return undefined;
	const result: LegacySessionModelState = {};
	const current = optionalString(raw.currentModelId);
	if (current !== undefined) result.currentModelId = current;
	if (Array.isArray(raw.availableModels)) {
		result.availableModels = raw.availableModels.flatMap(model =>
			isRecord(model) && typeof model.modelId === "string"
				? [{ modelId: model.modelId, name: typeof model.name === "string" ? model.name : model.modelId }]
				: [],
		);
	}
	return result;
}

export function parseSessionSetup(raw: unknown): SessionSetupResponse {
	if (!isRecord(raw)) throw new AgyError("protocol", "Session setup response is not an object");
	const result: SessionSetupResponse = {};
	const sessionId = optionalString(raw.sessionId);
	if (sessionId !== undefined) result.sessionId = sessionId;
	const configOptions = parseConfigOptions(raw.configOptions);
	if (configOptions) result.configOptions = configOptions;
	const modes = parseModes(raw.modes);
	if (modes) result.modes = modes;
	const models = parseLegacyModels(raw.models);
	if (models) result.models = models;
	if (isRecord(raw._meta)) result._meta = raw._meta;
	return result;
}

function parseContentBlock(raw: unknown): ContentBlock | undefined {
	if (!isRecord(raw) || typeof raw.type !== "string") return undefined;
	switch (raw.type) {
		case "text":
			return typeof raw.text === "string" ? { type: "text", text: raw.text } : undefined;
		case "image":
			return typeof raw.data === "string" && typeof raw.mimeType === "string" ? { type: "image", data: raw.data, mimeType: raw.mimeType } : undefined;
		case "resource_link":
			return typeof raw.uri === "string" ? { type: "resource_link", uri: raw.uri, name: typeof raw.name === "string" ? raw.name : raw.uri } : undefined;
		case "resource":
			if (isRecord(raw.resource) && typeof raw.resource.uri === "string") {
				const text = optionalString(raw.resource.text);
				return { type: "resource", resource: text === undefined ? { uri: raw.resource.uri } : { uri: raw.resource.uri, text } };
			}
			return undefined;
		default:
			return undefined;
	}
}

const TOOL_STATUSES: Record<string, ToolCallStatus> = {
	pending: "pending",
	in_progress: "in_progress",
	completed: "completed",
	failed: "failed",
};

function parseToolCall(raw: Record<string, unknown>): ToolCallFields | undefined {
	if (typeof raw.toolCallId !== "string") return undefined;
	const fields: ToolCallFields = { toolCallId: raw.toolCallId };
	const name = optionalString(raw.name);
	if (name !== undefined) fields.name = name;
	const title = optionalString(raw.title);
	if (title !== undefined) fields.title = title;
	const kind = optionalString(raw.kind);
	if (kind !== undefined) fields.kind = kind;
	if (typeof raw.status === "string" && raw.status in TOOL_STATUSES) fields.status = TOOL_STATUSES[raw.status] ?? null;
	if (Array.isArray(raw.content)) {
		const content: ToolCallContent[] = [];
		for (const entry of raw.content) {
			if (!isRecord(entry)) continue;
			if (entry.type === "content") {
				const block = parseContentBlock(entry.content);
				if (block) content.push({ type: "content", content: block });
			} else if (entry.type === "diff" && typeof entry.path === "string" && typeof entry.newText === "string") {
				content.push({ type: "diff", path: entry.path, oldText: optionalString(entry.oldText) ?? null, newText: entry.newText });
			} else if (entry.type === "terminal" && typeof entry.terminalId === "string") {
				content.push({ type: "terminal", terminalId: entry.terminalId });
			}
		}
		fields.content = content;
	}
	if (Array.isArray(raw.locations)) {
		fields.locations = raw.locations.flatMap(location =>
			isRecord(location) && typeof location.path === "string" ? [{ path: location.path, line: optionalNumber(location.line) ?? null }] : [],
		);
	}
	if ("rawInput" in raw) fields.rawInput = raw.rawInput;
	if ("rawOutput" in raw) fields.rawOutput = raw.rawOutput;
	return fields;
}

/** Known update kinds this client consumes. Others (capability-gated, future) are ignored. */
const KNOWN_UPDATES: Record<string, true> = {
	agent_message_chunk: true,
	agent_thought_chunk: true,
	user_message_chunk: true,
	tool_call: true,
	tool_call_update: true,
	plan: true,
	available_commands_update: true,
	current_mode_update: true,
	config_option_update: true,
	session_info_update: true,
	usage_update: true,
};

/** `undefined`: malformed. `"ignored"`: well-formed but of a kind this client does not consume. */
export function parseSessionNotification(raw: unknown): SessionNotification | "ignored" | undefined {
	if (!isRecord(raw) || typeof raw.sessionId !== "string" || !isRecord(raw.update)) return undefined;
	if (typeof raw.update.sessionUpdate !== "string") return undefined;
	if (!KNOWN_UPDATES[raw.update.sessionUpdate]) return "ignored";
	const update = parseUpdate(raw.update);
	return update ? { sessionId: raw.sessionId, update } : undefined;
}

function parseUpdate(raw: Record<string, unknown>): SessionUpdate | undefined {
	const kind = raw.sessionUpdate;
	switch (kind) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
		case "user_message_chunk": {
			const content = parseContentBlock(raw.content);
			if (!content) return undefined;
			return { sessionUpdate: kind, content, messageId: optionalString(raw.messageId) ?? null };
		}
		case "tool_call":
		case "tool_call_update": {
			const fields = parseToolCall(raw);
			return fields ? { sessionUpdate: kind, ...fields } : undefined;
		}
		case "plan":
			return {
				sessionUpdate: "plan",
				entries: Array.isArray(raw.entries)
					? raw.entries.flatMap(entry =>
							isRecord(entry) && typeof entry.content === "string"
								? [{ content: entry.content, priority: optionalString(entry.priority) ?? "medium", status: optionalString(entry.status) ?? "pending" }]
								: [],
						)
					: [],
			};
		case "available_commands_update":
			return {
				sessionUpdate: "available_commands_update",
				availableCommands: Array.isArray(raw.availableCommands)
					? raw.availableCommands.flatMap(command =>
							isRecord(command) && typeof command.name === "string"
								? [{ name: command.name, description: optionalString(command.description) ?? "" }]
								: [],
						)
					: [],
			};
		case "current_mode_update":
			return typeof raw.currentModeId === "string" ? { sessionUpdate: "current_mode_update", currentModeId: raw.currentModeId } : undefined;
		case "config_option_update": {
			const configOptions = parseConfigOptions(raw.configOptions);
			return configOptions ? { sessionUpdate: "config_option_update", configOptions } : undefined;
		}
		case "session_info_update":
			return { sessionUpdate: "session_info_update", title: optionalString(raw.title) ?? null, updatedAt: optionalString(raw.updatedAt) ?? null };
		case "usage_update": {
			const used = optionalNumber(raw.used);
			const size = optionalNumber(raw.size);
			return used === undefined || size === undefined ? undefined : { sessionUpdate: "usage_update", used, size };
		}
		default:
			return undefined;
	}
}

export function parsePermissionRequest(raw: unknown): RequestPermissionRequest | undefined {
	if (!isRecord(raw) || typeof raw.sessionId !== "string" || !isRecord(raw.toolCall) || !Array.isArray(raw.options)) return undefined;
	const toolCall = parseToolCall(raw.toolCall);
	if (!toolCall) return undefined;
	const options: PermissionOption[] = raw.options.flatMap(option =>
		isRecord(option) && typeof option.optionId === "string" && typeof option.kind === "string"
			? [{ optionId: option.optionId, name: typeof option.name === "string" ? option.name : option.optionId, kind: option.kind }]
			: [],
	);
	return { sessionId: raw.sessionId, toolCall, options };
}

export function parsePromptResponse(raw: unknown): PromptResponse {
	if (!isRecord(raw) || typeof raw.stopReason !== "string") throw new AgyError("protocol", "session/prompt returned no stopReason");
	const response: PromptResponse = { stopReason: raw.stopReason };
	if (isRecord(raw.usage)) {
		const usage: PromptUsage = {};
		for (const key of ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"] as const) {
			const value = optionalNumber(raw.usage[key]);
			if (value !== undefined) usage[key] = value;
		}
		response.usage = usage;
	}
	return response;
}

export function parseListSessions(raw: unknown): ListSessionsResponse {
	if (!isRecord(raw) || !Array.isArray(raw.sessions)) throw new AgyError("protocol", "session/list returned no sessions array");
	return {
		sessions: raw.sessions.flatMap(session =>
			isRecord(session) && typeof session.sessionId === "string" && typeof session.cwd === "string"
				? [{ sessionId: session.sessionId, cwd: session.cwd, title: optionalString(session.title) ?? null, updatedAt: optionalString(session.updatedAt) ?? null }]
				: [],
		),
		nextCursor: optionalString(raw.nextCursor) ?? null,
	};
}
