/**
 * Antigravity permission requests, decided the way OMP decides its own tool calls: OMP's approval
 * settings allow, deny or ask (see approval-policy.ts). Asking uses OMP's approval dialog; no UI, a
 * dismissed dialog, a timeout or a cancelled turn answer `cancelled` (or the runtime's own reject
 * option when the user picked deny). An allowed request is answered for this call only.
 */

import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from "../acp/types.ts";
import type { PermissionAsker } from "../sessions/turn.ts";
import { isRecord } from "../util/guards.ts";
import { SERVER_NAME } from "../sessions/native-mcp.ts";
import { scrubSecrets } from "../diagnostics/redact.ts";
import { type ApprovalSettings, decideApproval, hostApprovalSettings, ompEquivalent } from "./approval-policy.ts";

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

function selected(option: PermissionOption): RequestPermissionResponse {
	return { outcome: { outcome: "selected", optionId: option.optionId } };
}

const MAX_DETAIL = 2_000;

/** Human-readable request details: the tool's own command/path fields, never the whole raw payload. */
export function describeRequest(request: RequestPermissionRequest): { title: string; details: string } {
	const call = request.toolCall;
	const input = call.rawInput;
	if (call.name === "call_mcp_tool" && isRecord(input) && input.ServerName === SERVER_NAME && typeof input.ToolName === "string") {
		const details = scrubSecrets(JSON.stringify(input.Arguments ?? {}));
		return { title: `OMP MCP: ${input.ToolName}`, details: details.length > MAX_DETAIL ? `${details.slice(0, MAX_DETAIL)}…` : details };
	}
	const tool = ompEquivalent(call.kind).tool;
	const title = `${tool.charAt(0).toUpperCase()}${tool.slice(1)}: ${call.title ?? call.toolCallId}`;
	const lines: string[] = [];
	if (isRecord(input)) {
		for (const [key, value] of Object.entries(input)) {
			if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
				lines.push(`${key}: ${String(value)}`);
			}
		}
	}
	for (const location of call.locations ?? []) lines.push(`path: ${location.path}${location.line ? `:${location.line}` : ""}`);
	for (const content of call.content ?? []) {
		if (content.type === "diff") lines.push(`edit: ${content.path}`);
	}
	let details = lines.join("\n");
	if (details.length > MAX_DETAIL) details = `${details.slice(0, MAX_DETAIL)}…`;
	return { title, details };
}

export function createPermissionAsker(
	getContext: () => ExtensionContext | undefined,
	cwd: string,
	getApprovalSettings: () => ApprovalSettings | undefined = hostApprovalSettings,
): PermissionAsker {
	return async (request, signal) => {
		if (signal.aborted) return CANCELLED;
		const allowOnce = request.options.find(o => o.kind === "allow_once");
		const allowAlways = request.options.find(o => o.kind === "allow_always");
		const rejectOnce = request.options.find(o => o.kind === "reject_once") ?? request.options.find(o => o.kind === "reject_always");
		const verdict = decideApproval(request, cwd, getApprovalSettings());
		if (verdict === "allow" && allowOnce) return selected(allowOnce);
		if (verdict === "deny") return rejectOnce ? selected(rejectOnce) : CANCELLED;

		const ctx = getContext();
		if (!ctx?.hasUI) return CANCELLED;
		const { title, details } = describeRequest(request);

		// OMP's native approval prompt when the host has it and the options map onto it exactly.
		if (ctx.ui.approve && allowOnce) {
			const answer = await ctx.ui.approve(
				{
					full: details ? `${title}\n${details}` : title,
					compact: title,
					...(allowAlways ? { session: `${allowAlways.name} (remembered by Antigravity)` } : {}),
				},
				{ signal },
			);
			if (signal.aborted) return CANCELLED;
			if (answer === "once") return selected(allowOnce);
			if (answer === "session" && allowAlways) return selected(allowAlways);
			return rejectOnce ? selected(rejectOnce) : CANCELLED;
		}

		// Fallback: the runtime's own option labels, plus an explicit cancel.
		const labels = request.options.map(o => `${o.name} (${o.kind})`);
		const choice = await ctx.ui.select(details ? `${title}\n${details}` : title, [...labels, "Cancel"], { signal });
		if (signal.aborted || choice === undefined) return CANCELLED;
		const index = labels.indexOf(choice);
		const option = index >= 0 ? request.options[index] : undefined;
		return option ? selected(option) : CANCELLED;
	};
}
