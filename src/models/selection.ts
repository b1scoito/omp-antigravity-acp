/**
 * Applying a model + reasoning level to a live session, with verification. A request is either
 * confirmed by the runtime's own `currentValue`s or fails with an actionable error; nothing falls
 * back to another model or level.
 */

import { AgyError, RpcError } from "../acp/errors.ts";
import type { SessionConfigOption } from "../acp/types.ts";
import { type ConfigState, readConfigState, type Roster, rosterModel } from "./roster.ts";

export interface SelectionTarget {
	modelId: string;
	/** Reasoning level value, exactly as the runtime names it. `undefined` keeps the session's level. */
	level?: string;
}

/** Minimal runtime surface needed to select; lets tests drive selection without a process. */
export interface ConfigSetter {
	setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfigOption[]>;
}

function selectionError(message: string, cause?: unknown): AgyError {
	return new AgyError("model-selection", message, cause === undefined ? undefined : { cause });
}

/** Validate a target against the roster without touching the runtime. */
export function checkTarget(roster: Roster | undefined, target: SelectionTarget): void {
	if (!roster) throw selectionError("No Antigravity model roster yet. Run `/antigravity refresh` to discover models from the runtime.");
	if (roster.source !== "config-options") {
		throw selectionError(
			"This Antigravity runtime exposes no `model` session config option (ACP v1). Model selection through the removed `session/set_model` draft is not supported; update the Antigravity CLI.",
		);
	}
	const model = rosterModel(roster, target.modelId);
	if (!model) {
		throw selectionError(`"${target.modelId}" is not in the Antigravity roster discovered over ACP. Run \`/antigravity refresh\`, then \`/antigravity models\`.`);
	}
	if (!model.offered) {
		throw selectionError(`The runtime no longer offers "${model.id}" (${model.name}). Run \`/antigravity refresh\`; check \`agy models\` and \`/antigravity doctor\` for an account or service-side change.`);
	}
	if (model.selectable === "rejected") {
		throw selectionError(`The runtime refused to select "${model.id}" during discovery: ${model.rejection ?? "unknown reason"}.`);
	}
	if (target.level !== undefined && model.levels) {
		if (model.levels.length === 0) {
			throw selectionError(`${model.name} has no selectable reasoning level in this runtime; "${target.level}" cannot be applied.`);
		}
		if (!model.levels.some(l => l.value === target.level)) {
			throw selectionError(`Reasoning level "${target.level}" is not offered for ${model.name}. Offered: ${model.levels.map(l => l.value).join(", ")}.`);
		}
	}
}

async function set(setter: ConfigSetter, sessionId: string, configId: string, value: string, what: string): Promise<ConfigState> {
	try {
		return readConfigState(await setter.setConfigOption(sessionId, configId, value));
	} catch (error) {
		if (error instanceof RpcError) {
			throw selectionError(`Antigravity rejected ${what} "${value}": ${error.message}`, error);
		}
		throw error;
	}
}

/**
 * Make the session run `target`. `state` is the session's last known config; the returned state is
 * what the runtime confirmed.
 */
export async function applySelection(
	setter: ConfigSetter,
	sessionId: string,
	roster: Roster | undefined,
	state: ConfigState,
	target: SelectionTarget,
): Promise<ConfigState> {
	checkTarget(roster, target);
	const resolved = roster as Roster;
	let next = state;
	if (next.model !== target.modelId) {
		next = await set(setter, sessionId, resolved.modelConfigId, target.modelId, "model");
		if (next.model !== target.modelId) {
			throw selectionError(`Antigravity did not confirm model "${target.modelId}" (it reports "${next.model ?? "none"}").`);
		}
	}
	if (target.level === undefined) return next;
	const levels = next.levels ?? rosterModel(resolved, target.modelId)?.levels ?? [];
	if (levels.length === 0 || !resolved.thoughtConfigId) {
		throw selectionError(`${target.modelId} has no selectable reasoning level in this runtime; "${target.level}" cannot be applied.`);
	}
	if (!levels.some(l => l.value === target.level)) {
		throw selectionError(`Reasoning level "${target.level}" is not offered for ${target.modelId}. Offered: ${levels.map(l => l.value).join(", ")}.`);
	}
	if (next.level !== target.level) {
		next = await set(setter, sessionId, resolved.thoughtConfigId, target.level, "reasoning level");
		if (next.model !== target.modelId || next.level !== target.level) {
			throw selectionError(
				`Antigravity did not confirm ${target.modelId} at "${target.level}" (it reports ${next.model ?? "?"} at "${next.level ?? "?"}").`,
			);
		}
	}
	return next;
}
