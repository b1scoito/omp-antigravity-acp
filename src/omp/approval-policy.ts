/**
 * OMP's own approval settings applied to Antigravity's permission requests, so an Antigravity tool
 * call asks exactly when the equivalent OMP tool call would: `tools.approvalMode` (`yolo` by default,
 * `--approval-mode` / `--auto-approve` included), per-tool `tools.approval` overrides and
 * `tools.restrictedFolders`. What cannot be judged the way OMP would (user `bash.patterns`, cached
 * grants) asks.
 */

import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgBashPatterns } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { cfgToolsApproval, cfgToolsApprovalMode, cfgToolsRestrictedFolders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { RequestPermissionRequest } from "../acp/types.ts";
import { isRecord } from "../util/guards.ts";

export type Tier = "read" | "write" | "exec";
export type ApprovalVerdict = "allow" | "deny" | "prompt";

export interface ApprovalSettings {
	mode: string;
	/** `tools.approval`: tool name → allow | deny | prompt. */
	policies: Record<string, unknown>;
	restrictedFolders: readonly string[];
	/** Whether the user configured `bash.patterns` (judged only by OMP's own bash tool). */
	bashPatterns: boolean;
}

/** The host's live settings; undefined when they are not available (then every request asks). */
export function hostApprovalSettings(): ApprovalSettings | undefined {
	try {
		const policies = cfgToolsApproval.get(settings);
		return {
			mode: String(cfgToolsApprovalMode.get(settings)),
			policies: isRecord(policies) ? policies : {},
			restrictedFolders: cfgToolsRestrictedFolders.get(settings),
			bashPatterns: cfgBashPatterns.get(settings).length > 0,
		};
	} catch {
		return undefined;
	}
}

/** The OMP tool an Antigravity tool kind corresponds to, and its capability tier. */
export function ompEquivalent(kind: string | null | undefined): { tool: string; tier: Tier } {
	switch (kind) {
		case "read":
			return { tool: "read", tier: "read" };
		case "search":
			return { tool: "grep", tier: "read" };
		case "fetch":
			return { tool: "fetch", tier: "read" };
		case "think":
			return { tool: "think", tier: "read" };
		case "edit":
		case "delete":
		case "move":
			return { tool: "edit", tier: "write" };
		case "execute":
			return { tool: "bash", tier: "exec" };
		default:
			return { tool: kind ?? "tool", tier: "exec" };
	}
}

const TIER_RANK: Record<Tier, number> = { read: 0, write: 1, exec: 2 };
const MODE_MAX_TIER: Record<string, Tier> = { "always-ask": "read", "always-ask-cached": "read", write: "write", yolo: "exec" };

function within(folder: string, target: string): boolean {
	// Windows and macOS file systems are case-insensitive by default; matching more is the safe side.
	const f = process.platform === "linux" ? folder : folder.toLowerCase();
	const t = process.platform === "linux" ? target : target.toLowerCase();
	return t === f || t.startsWith(f.endsWith(sep) ? f : `${f}${sep}`);
}

/** Paths the call touches; a command without paths runs in the session's directory. */
function touchedPaths(request: RequestPermissionRequest, cwd: string): string[] {
	const paths = (request.toolCall.locations ?? []).map(l => resolve(cwd, l.path));
	for (const content of request.toolCall.content ?? []) if (content.type === "diff") paths.push(resolve(cwd, content.path));
	return paths.length > 0 ? paths : [resolve(cwd)];
}

export function decideApproval(request: RequestPermissionRequest, cwd: string, config: ApprovalSettings | undefined): ApprovalVerdict {
	if (!config) return "prompt";
	const { tool, tier } = ompEquivalent(request.toolCall.kind);
	const policy = config.policies[tool];
	if (policy === "deny") return "deny";
	if (config.restrictedFolders.length > 0) {
		const folders = config.restrictedFolders.map(f => resolve(cwd, f === "~" || f.startsWith("~/") || f.startsWith("~\\") ? join(homedir(), f.slice(1)) : f));
		if (touchedPaths(request, cwd).some(p => folders.some(f => within(f, p)))) return "prompt";
	}
	if (policy === "allow" || policy === "prompt") return policy;
	if (tool === "bash" && config.bashPatterns) return "prompt";
	const maxTier = MODE_MAX_TIER[config.mode];
	return maxTier !== undefined && TIER_RANK[tier] <= TIER_RANK[maxTier] ? "allow" : "prompt";
}
