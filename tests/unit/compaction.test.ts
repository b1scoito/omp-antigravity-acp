import { describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionEnabled as auto, cfgCompactionIdleEnabled as idle } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { syncCompaction } from "../../src/omp/compaction.ts";

const policy = (scope: Settings) => [auto.get(scope), idle.get(scope)];

describe("Antigravity compaction ownership", () => {
	test("repeated tool turns leave the same gate in place, then native turns restore the original layers", () => {
		const scope = Settings.isolated({ "compaction.enabled": true });
		const before = scope.getGlobalSettings();
		syncCompaction(scope, true);
		const revision = scope.revision;
		for (let i = 0; i < 6; i++) syncCompaction(scope, true);
		expect(scope.revision).toBe(revision);
		expect(policy(scope)).toEqual([false, false]);
		syncCompaction(scope, false);
		expect(policy(scope)).toEqual([true, true]);
		expect(scope.hasRuntimeOverride(auto)).toBe(true);
		expect(scope.hasRuntimeOverride(idle)).toBe(false);
		expect(scope.getGlobalSettings()).toEqual(before);
	});

	test("an agy parent does not disable native workers or overwrite an explicit child opt-out", () => {
		const parent = Settings.isolated();
		syncCompaction(parent, true);
		const native = parent.overlay();
		const optedOut = parent.overlay({ "compaction.enabled": false });
		const gemini = parent.overlay();
		syncCompaction(native, false);
		syncCompaction(optedOut, false);
		syncCompaction(gemini, true);
		expect(policy(native)).toEqual([true, true]);
		expect(policy(optedOut)).toEqual([false, true]);
		expect(policy(parent)).toEqual([false, false]);
		syncCompaction(parent, false);
		expect(policy(gemini)).toEqual([false, false]);
		syncCompaction(native, false);
		expect(native.hasRuntimeOverride(auto)).toBe(false);
		syncCompaction(gemini, undefined);
		expect(policy(gemini)).toEqual([true, true]);
	});

	test("a child can switch to agy and back while its native parent and sibling keep their policies", () => {
		const parent = Settings.isolated({ "compaction.idleEnabled": false });
		const child = parent.overlay();
		const sibling = parent.overlay();
		syncCompaction(child, true);
		expect(policy(child)).toEqual([false, false]);
		expect(policy(parent)).toEqual([true, false]);
		expect(policy(sibling)).toEqual([true, false]);
		syncCompaction(child, false);
		expect(policy(child)).toEqual([true, false]);
	});
});
