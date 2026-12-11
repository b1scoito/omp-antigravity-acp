/**
 * Capability-driven model discovery against a live runtime.
 *
 * One throwaway ACP session (never prompted, closed afterwards, so it does not appear in agy's
 * conversation list) is opened and every advertised model value is selected once with
 * `session/set_config_option`. That proves selectability and records each model's reasoning levels,
 * which agy only reports for the currently selected model. Legacy variant ids (`gemini-4-neon-xhigh`)
 * are selected the same way to learn, from the runtime's own answer, which (model, level) each one
 * means. These calls are local to the runtime: no inference is performed.
 */

import { AgyError, asAgyError } from "../acp/errors.ts";
import type { CliModel } from "../runtime/binary.ts";
import type { AgyRuntime } from "../runtime/process.ts";
import { readConfigState, type Roster, rosterFromSetup } from "./roster.ts";

export async function discoverRoster(runtime: AgyRuntime, cwd: string): Promise<Roster> {
	const setup = await runtime.newSession(cwd);
	const sessionId = setup.sessionId;
	const roster = rosterFromSetup(setup, runtime.initialize.agentInfo?.version);
	if (!roster) {
		await closeQuietly(runtime, sessionId);
		throw new AgyError("protocol", "The runtime advertised neither a model config option nor legacy models in session/new");
	}
	// Updates on this session are ignored: usage_update arrives asynchronously, so its size cannot be
	// attributed to a model while selections change back to back. Live turns record context windows.
	const detach = runtime.attach(sessionId, {
		onUpdate() {},
		async onPermission() {
			return { outcome: { outcome: "cancelled" } };
		},
	});
	try {
		if (roster.source === "config-options") {
			for (const model of roster.models) {
				try {
					const state = readConfigState(await runtime.setConfigOption(sessionId, roster.modelConfigId, model.id));
					if (state.model === model.id) {
						model.selectable = "verified";
						model.levels = state.levels ?? [];
					} else {
						model.selectable = "rejected";
						model.rejection = `runtime kept "${state.model ?? "?"}" selected`;
					}
				} catch (error) {
					const agyError = asAgyError(error);
					if (agyError.kind === "runtime-terminated" || agyError.kind === "transport") throw agyError;
					model.selectable = "rejected";
					model.rejection = agyError.message;
				}
			}
			for (const variant of roster.legacy) {
				try {
					const state = readConfigState(await runtime.setConfigOption(sessionId, roster.modelConfigId, variant.id));
					const owner = roster.models.find(m => m.id === state.model);
					if (owner) owner.variants.push({ id: variant.id, name: variant.name, ...(state.level ? { level: state.level } : {}) });
					else roster.unmappedLegacy.push({ ...variant, error: `runtime selected "${state.model ?? "?"}"` });
				} catch (error) {
					const agyError = asAgyError(error);
					if (agyError.kind === "runtime-terminated" || agyError.kind === "transport") throw agyError;
					roster.unmappedLegacy.push({ ...variant, error: agyError.message });
				}
			}
		} else {
			// Legacy-only runtime: each id is selected as a whole; there is no level option to read.
			for (const model of roster.models) model.selectable = "unprobed";
		}
		roster.complete = true;
		roster.images = runtime.initialize.agentCapabilities?.promptCapabilities?.image === true;
		roster.discoveredAt = new Date().toISOString();
		return roster;
	} finally {
		detach();
		await closeQuietly(runtime, sessionId);
	}
}

async function closeQuietly(runtime: AgyRuntime, sessionId: string): Promise<void> {
	if (!runtime.initialize.agentCapabilities?.sessionCapabilities?.close) return;
	try {
		await runtime.closeSession(sessionId);
	} catch {
		// Best effort: an unclosed, never-prompted session is not persisted by agy.
	}
}

export interface RosterComparison {
	/** In `agy models` but not reachable through ACP (neither a model value nor a mapped variant). */
	cliOnly: CliModel[];
	/** Advertised by ACP (legacy list) but absent from `agy models`. */
	acpOnly: Array<{ id: string; name: string }>;
	/** Advertised by ACP's legacy list but rejected by set_config_option. */
	unselectable: Array<{ id: string; name: string; error?: string }>;
	/** ACP model values that refused selection. */
	rejectedModels: Array<{ id: string; reason?: string }>;
}

/** Diagnostic comparison by exact id; no id is derived from another. */
export function compareWithCli(roster: Roster, cli: readonly CliModel[]): RosterComparison {
	const reachable = new Set<string>();
	for (const model of roster.models) {
		if (model.selectable !== "rejected") reachable.add(model.id);
		for (const variant of model.variants) reachable.add(variant.id);
	}
	const cliIds = new Set(cli.map(m => m.id));
	return {
		cliOnly: cli.filter(m => !reachable.has(m.id)),
		acpOnly: roster.legacy.filter(m => !cliIds.has(m.id)),
		unselectable: roster.unmappedLegacy,
		rejectedModels: roster.models.filter(m => m.selectable === "rejected").map(m => ({ id: m.id, ...(m.rejection ? { reason: m.rejection } : {}) })),
	};
}
