/**
 * Process-wide roster holder: the last complete discovery (cached on disk so OMP can list models
 * before any runtime starts), merged with configuration updates seen on live sessions.
 */

import { join } from "node:path";
import type { SessionConfigOption } from "../acp/types.ts";
import { isRecord } from "../util/guards.ts";
import { readState, writeState } from "../util/store.ts";
import { mergeConfigUpdate, type Roster } from "./roster.ts";

export type RosterListener = (roster: Roster | undefined, reason: string) => void;

export class RosterStore {
	readonly path: string;
	#roster: Roster | undefined;
	readonly #listeners = new Set<RosterListener>();

	constructor(directory: string) {
		this.path = join(directory, "roster.json");
		const cached = readState(this.path);
		if (isRecord(cached) && cached.schema === 1 && Array.isArray(cached.models)) {
			const roster = cached as unknown as Roster; // own file, written by #persist
			// A cache from before `offered` existed treats every model as offered.
			for (const model of roster.models) model.offered ??= true;
			this.#roster = roster;
		}
	}

	get roster(): Roster | undefined {
		return this.#roster;
	}

	/** True when the roster came from disk and has not been confirmed by a runtime in this process. */
	cachedOnly = true;

	onChange(listener: RosterListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Replace with a complete discovery. A runtime version change invalidates the old roster by replacement. */
	replace(roster: Roster, reason: string): void {
		this.#roster = roster;
		this.cachedOnly = false;
		this.#persist();
		this.#emit(reason);
	}

	/** Merge a live config update. Emits only when the offered model set changed. */
	merge(options: readonly SessionConfigOption[]): void {
		const roster = this.#roster;
		if (!roster) return;
		if (mergeConfigUpdate(roster, options)) {
			this.#persist();
			this.#emit("runtime configuration update");
		}
	}

	/** Record the context window a live turn reported for `modelId`. */
	noteContextWindow(modelId: string, size: number): void {
		const model = this.#roster?.models.find(m => m.id === modelId);
		if (!model || model.contextWindow === size || size <= 0) return;
		model.contextWindow = size;
		this.#persist();
		this.#emit("context window reported");
	}

	clear(): void {
		this.#roster = undefined;
		this.#emit("cleared");
	}

	#persist(): void {
		if (this.#roster) writeState(this.path, this.#roster);
	}

	#emit(reason: string): void {
		for (const listener of this.#listeners) listener(this.#roster, reason);
	}
}
