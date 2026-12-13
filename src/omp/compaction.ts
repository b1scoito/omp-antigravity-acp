/** Antigravity keeps its own context. Stop OMP's scheduler before it announces an
 * attempt, rather than cancelling every threshold pass after an MCP tool result. */
import type { OverlayLayers, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionEnabled, cfgCompactionIdleEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { isRecord } from "../util/guards.ts";

const FLAGS = [cfgCompactionEnabled, cfgCompactionIdleEnabled] as const;
type Flag = typeof FLAGS[number];
interface Override {
	value: boolean;
	previous?: boolean;
}

// Each Task worker has a settings overlay that reads through to its parent live.
// An agy parent's temporary opt-out must not disable a native child's maintenance.
const overrides = new WeakMap<Settings, Map<Flag, Override>>();

function restore(scope: Settings, flag: Flag, change: Override): void {
	// A later user or host override wins.
	if (flag.get(scope) !== change.value || !scope.hasRuntimeOverride(flag)) return;
	if (change.previous === undefined) flag.clearOverride(scope);
	else flag.override(scope, change.previous);
}

/** `undefined` releases the session, including a worker's local inheritance guard. */
export function syncCompaction(scope: Settings, antigravity: boolean | undefined): void {
	const parent = scope.overlayParent();
	const inherited = parent && overrides.get(parent);
	let owned = overrides.get(scope);
	if (!antigravity && !owned && !inherited) return;
	let layers: OverlayLayers | undefined;
	for (const flag of FLAGS) {
		const saved = owned?.get(flag);
		const parentDisabled = inherited?.get(flag)?.value === false;
		const target = antigravity ? false : antigravity === false && parentDisabled ? true : undefined;
		if (saved) {
			if (saved.value === target && flag.get(scope) === target) continue;
			restore(scope, flag, saved);
			owned?.delete(flag);
		}
		if (target === undefined) continue;
		const current = flag.get(scope);
		if (current === target && (target || !parentDisabled)) continue;
		let previous: boolean | undefined;
		if (parent?.hasRuntimeOverride(flag)) {
			// hasRuntimeOverride includes the parent. Preserve only an override owned by
			// this overlay, and never turn on a flag explicitly disabled for this child.
			layers ??= scope.overlayLayers();
			const { overrides: local, global } = layers;
			const key = flag.id === "compaction.enabled" ? "enabled" : "idleEnabled";
			const value = isRecord(local.compaction) ? local.compaction[key] : undefined;
			if (typeof value === "boolean") previous = value;
			if (target && (previous === false || (isRecord(global.compaction) && global.compaction[key] === false))) continue;
		} else if (scope.hasRuntimeOverride(flag)) previous = current;
		if (previous === target) continue;
		if (!owned) {
			owned = new Map();
			overrides.set(scope, owned);
		}
		owned.set(flag, { value: target, previous });
		flag.override(scope, target);
	}
	if (owned?.size === 0) overrides.delete(scope);
}
