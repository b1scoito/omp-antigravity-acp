/**
 * The model roster as the running ACP session reports it.
 *
 * agy 1.5.29 describes models two ways at once (verified, see docs/FINDINGS.md):
 *  - `configOptions` (ACP v1 stable): a `model` select whose values are families such as
 *    `gemini-4-neon`, plus a `thought_level` select whose values depend on the selected model;
 *  - legacy `models.availableModels` (removed from the spec): variant ids such as
 *    `gemini-4-neon-xhigh`, identical to `agy models` output.
 * Config options are authoritative. Values are opaque: nothing here derives one id from another by
 * string manipulation; variant → (model, level) mappings are recorded only from runtime answers.
 */

import type {
	SessionConfigOption,
	SessionConfigSelectOption,
	SessionSetupResponse,
} from "../acp/types.ts";
import { isRecord } from "../util/guards.ts";

export interface LevelOption {
	value: string;
	name: string;
}

export type Selectability = "verified" | "rejected" | "unprobed";

export interface RosterModel {
	/** Opaque value of the runtime's model option. Also the OMP model id. */
	id: string;
	name: string;
	description?: string;
	/** Reasoning levels offered while this model is selected; `[]` = none; `undefined` = not yet observed. */
	levels?: LevelOption[];
	/** Whether selecting this value succeeded during discovery. */
	selectable: Selectability;
	/**
	 * False when a later config update no longer lists it. Kept (not dropped) because agy has been
	 * seen advertising a short roster while its backend calls fail; a full refresh replaces the roster.
	 */
	offered: boolean;
	rejection?: string;
	/** Context window from `usage_update.size` during a turn on this model. */
	contextWindow?: number;
	/** Legacy/CLI variant ids the runtime mapped onto this model, with the level each selected. */
	variants: Array<{ id: string; name: string; level?: string }>;
}

export interface Roster {
	schema: 1;
	source: "config-options" | "legacy-models";
	modelConfigId: string;
	thoughtConfigId?: string;
	modeConfigId?: string;
	models: RosterModel[];
	/** Legacy `models.availableModels` exactly as advertised. */
	legacy: Array<{ id: string; name: string }>;
	/** Legacy variants the runtime refused or did not map. */
	unmappedLegacy: Array<{ id: string; name: string; error?: string }>;
	modes: LevelOption[];
	agentVersion?: string;
	tier?: string;
	discoveredAt: string;
	/** True when every model was probed with set_config_option. */
	complete: boolean;
	/** `promptCapabilities.image` of the runtime that produced this roster. */
	images?: boolean;
}

const THOUGHT_IDS = ["thought_level", "thinking_level", "reasoning_effort"];

export function flattenSelect(option: SessionConfigOption | undefined): SessionConfigSelectOption[] {
	if (!option || option.type !== "select") return [];
	const out: SessionConfigSelectOption[] = [];
	for (const entry of option.options) {
		if ("group" in entry) out.push(...entry.options);
		else out.push(entry);
	}
	return out;
}

export function findModelOption(options: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
	if (!options) return undefined;
	return options.find(o => o.type === "select" && o.category === "model") ?? options.find(o => o.type === "select" && o.id === "model");
}

export function findThoughtOption(options: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
	if (!options) return undefined;
	return (
		options.find(o => o.type === "select" && o.category === "thought_level") ??
		options.find(o => o.type === "select" && THOUGHT_IDS.includes(o.id))
	);
}

export function findModeOption(options: readonly SessionConfigOption[] | null | undefined): SessionConfigOption | undefined {
	if (!options) return undefined;
	return options.find(o => o.type === "select" && o.category === "mode") ?? options.find(o => o.type === "select" && o.id === "mode");
}

export function currentSelect(option: SessionConfigOption | undefined): string | undefined {
	return option?.type === "select" ? option.currentValue : undefined;
}

/** Effective (model, level) as reported by a configOptions list. */
export interface ConfigState {
	model?: string;
	level?: string;
	levels?: LevelOption[];
	mode?: string;
}

export function readConfigState(options: readonly SessionConfigOption[] | null | undefined): ConfigState {
	const thought = findThoughtOption(options);
	const state: ConfigState = {};
	const model = currentSelect(findModelOption(options));
	if (model !== undefined) state.model = model;
	const mode = currentSelect(findModeOption(options));
	if (mode !== undefined) state.mode = mode;
	if (thought) {
		const level = currentSelect(thought);
		if (level !== undefined) state.level = level;
		state.levels = flattenSelect(thought).map(o => ({ value: o.value, name: o.name }));
	} else if (options && findModelOption(options)) {
		state.levels = [];
	}
	return state;
}

function tierName(meta: Record<string, unknown> | undefined): string | undefined {
	const antigravity = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
	const tier = antigravity && isRecord(antigravity.tier) ? antigravity.tier : undefined;
	return tier && typeof tier.name === "string" ? tier.name : undefined;
}

/** Roster from one session/new answer, before any probing. */
export function rosterFromSetup(setup: SessionSetupResponse, agentVersion: string | undefined): Roster | undefined {
	const legacy = (setup.models?.availableModels ?? []).map(m => ({ id: m.modelId, name: m.name }));
	const modelOption = findModelOption(setup.configOptions);
	const thought = findThoughtOption(setup.configOptions);
	const mode = findModeOption(setup.configOptions);
	const base = {
		schema: 1 as const,
		legacy,
		unmappedLegacy: [],
		modes: flattenSelect(mode).map(o => ({ value: o.value, name: o.name })),
		discoveredAt: new Date().toISOString(),
		complete: false,
		...(agentVersion ? { agentVersion } : {}),
		...(tierName(setup._meta) ? { tier: tierName(setup._meta) } : {}),
		...(thought ? { thoughtConfigId: thought.id } : {}),
		...(mode ? { modeConfigId: mode.id } : {}),
	};
	if (modelOption) {
		const state = readConfigState(setup.configOptions);
		return {
			...base,
			source: "config-options",
			modelConfigId: modelOption.id,
			models: flattenSelect(modelOption).map(option => ({
				id: option.value,
				name: option.name,
				...(option.description ? { description: option.description } : {}),
				...(option.value === state.model && state.levels ? { levels: state.levels } : {}),
				selectable: "unprobed" as const,
				offered: true,
				variants: [],
			})),
		};
	}
	if (legacy.length > 0) {
		// Runtime without a model config option: each legacy id is its own model, no separate levels.
		return {
			...base,
			source: "legacy-models",
			modelConfigId: "",
			models: legacy.map(m => ({ id: m.id, name: m.name, levels: [], selectable: "unprobed" as const, offered: true, variants: [] })),
		};
	}
	return undefined;
}

export function rosterModel(roster: Roster | undefined, id: string): RosterModel | undefined {
	return roster?.models.find(m => m.id === id);
}

/**
 * Apply a config_option_update / set_config_option answer to a roster: new model values are added as
 * unprobed, values no longer listed are flagged `offered: false`, and the selected model's level list
 * is refreshed. Returns whether the offered set changed.
 */
export function mergeConfigUpdate(roster: Roster, options: readonly SessionConfigOption[]): boolean {
	const modelOption = roster.source === "config-options" ? findModelOption(options) : undefined;
	if (!modelOption) return false;
	const listed = new Map(flattenSelect(modelOption).map(o => [o.value, o]));
	let changed = false;
	for (const model of roster.models) {
		const offered = listed.has(model.id);
		if (model.offered !== offered) {
			model.offered = offered;
			changed = true;
		}
		listed.delete(model.id);
	}
	for (const option of listed.values()) {
		roster.models.push({ id: option.value, name: option.name, selectable: "unprobed", offered: true, variants: [] });
		changed = true;
	}
	const state = readConfigState(options);
	const selected = state.model === undefined ? undefined : roster.models.find(m => m.id === state.model);
	if (selected && state.levels) selected.levels = state.levels;
	return changed;
}
