import { describe, expect, test } from "bun:test";
import { AgyError, RpcError } from "../../src/acp/errors.ts";
import type { SessionConfigOption } from "../../src/acp/types.ts";
import { compareWithCli } from "../../src/models/discovery.ts";
import { mergeConfigUpdate, readConfigState, type Roster, rosterFromSetup } from "../../src/models/roster.ts";
import { applySelection, type ConfigSetter } from "../../src/models/selection.ts";
import { providerModels } from "../../src/omp/provider.ts";

function options(model: string, levels: string[] | undefined, level?: string, values = ["fam/a:1", "gemini-4-neon", "orchestrator"]): SessionConfigOption[] {
	const out: SessionConfigOption[] = [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: model,
			// One flat option and one group: both shapes are in the v1 schema.
			options: [{ value: values[0] ?? "", name: "A" }, { group: "g", name: "Group", options: values.slice(1).map(v => ({ value: v, name: v })) }],
		},
	];
	if (levels) out.push({ id: "effort_x", name: "Thinking", category: "thought_level", type: "select", currentValue: level ?? levels[0] ?? "", options: levels.map(l => ({ value: l, name: l })) });
	out.push({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] });
	return out;
}

function roster(): Roster {
	const r = rosterFromSetup({ configOptions: options("gemini-4-neon", ["low", "high", "xhigh"], "high"), models: { availableModels: [{ modelId: "gemini-4-neon-xhigh", name: "Neon (XHigh)" }] } }, "1.0.0");
	if (!r) throw new Error("no roster");
	for (const m of r.models) {
		m.selectable = "verified";
		m.levels ??= [];
	}
	return r;
}

describe("roster", () => {
	test("preserves opaque ids, flattens groups and finds options by category", () => {
		const r = roster();
		expect(r.source).toBe("config-options");
		expect(r.models.map(m => m.id)).toEqual(["fam/a:1", "gemini-4-neon", "orchestrator"]);
		expect(r.thoughtConfigId).toBe("effort_x");
		expect(r.modeConfigId).toBe("mode");
		expect(r.models.find(m => m.id === "gemini-4-neon")?.levels?.map(l => l.value)).toEqual(["low", "high", "xhigh"]);
		expect(r.legacy).toEqual([{ id: "gemini-4-neon-xhigh", name: "Neon (XHigh)" }]);
		expect(r.tier).toBeUndefined();
	});

	test("legacy-only runtimes yield one model per legacy id and no OMP models", () => {
		const r = rosterFromSetup({ models: { availableModels: [{ modelId: "x-high", name: "X" }] } }, undefined);
		expect(r?.source).toBe("legacy-models");
		expect(providerModels(r, true)).toEqual([]);
	});

	test("readConfigState reports no levels for a model without a thought option", () => {
		expect(readConfigState(options("orchestrator", undefined))).toEqual({ model: "orchestrator", mode: "default", levels: [] });
	});

	test("config updates add new models, flag missing ones and refresh levels; nothing is dropped", () => {
		const r = roster();
		const changed = mergeConfigUpdate(r, options("gemini-5-new", ["low"], "low", ["gemini-4-neon", "gemini-5-new"]));
		expect(changed).toBe(true);
		expect(r.models.map(m => [m.id, m.offered, m.selectable])).toEqual([
			["fam/a:1", false, "verified"],
			["gemini-4-neon", true, "verified"],
			["orchestrator", false, "verified"],
			["gemini-5-new", true, "unprobed"],
		]);
		expect(r.models.at(-1)?.levels).toEqual([{ value: "low", name: "low" }]);
		expect(mergeConfigUpdate(r, options("gemini-5-new", ["low"], "low", ["gemini-4-neon", "gemini-5-new"]))).toBe(false);
	});

	test("compareWithCli matches exact ids only", () => {
		const r = roster();
		r.models[1]?.variants.push({ id: "gemini-4-neon-xhigh", name: "x", level: "xhigh" });
		const diff = compareWithCli(r, [
			{ id: "gemini-4-neon-xhigh", name: "x" },
			{ id: "gemini-4-neon-low", name: "l" },
		]);
		expect(diff.cliOnly.map(m => m.id)).toEqual(["gemini-4-neon-low"]);
		expect(diff.acpOnly).toEqual([]);
	});

	test("providerModels exposes only offered, non-rejected models with OMP-nameable efforts", () => {
		const r = roster();
		const neon = r.models[1];
		if (neon) neon.levels = [{ value: "low", name: "Low" }, { value: "xhigh", name: "Extra" }, { value: "turbo", name: "Turbo" }];
		const rejected = r.models[0];
		if (rejected) rejected.selectable = "rejected";
		const models = providerModels(r, false);
		expect(models.map(m => m.id)).toEqual(["gemini-4-neon", "orchestrator"]);
		expect(models[0]?.thinking?.efforts).toEqual(["low", "xhigh"] as never);
		expect(models[0]?.reasoning).toBe(true);
		expect(models[1]?.reasoning).toBe(false);
		expect(models[0]?.input).toEqual(["text"]);
		// Unknown to the price list: unpriced, never a guess.
		expect(models[0]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	test("providerModels prices known models at their list price", () => {
		const neonPrice = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
		const models = providerModels(roster(), false, id => (id === "gemini-4-neon" ? neonPrice : undefined));
		expect(models.find(m => m.id === "gemini-4-neon")?.cost).toEqual(neonPrice);
		expect(models.find(m => m.id === "orchestrator")?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});
});

class FakeSetter implements ConfigSetter {
	state = { model: "gemini-4-neon", level: "high" };
	calls: string[] = [];
	misreportModel: string | undefined;
	async setConfigOption(_sessionId: string, configId: string, value: string): Promise<SessionConfigOption[]> {
		this.calls.push(`${configId}=${value}`);
		if (configId === "model") {
			if (!["fam/a:1", "gemini-4-neon", "orchestrator"].includes(value)) throw new RpcError("session/set_config_option", -32602, `Unknown model ID: ${value}`);
			this.state.model = this.misreportModel ?? value;
		} else this.state.level = value;
		const levels = this.state.model === "orchestrator" ? undefined : ["low", "high", "xhigh"];
		return options(this.state.model, levels, this.state.level);
	}
}

describe("selection", () => {
	test("selects model then level and verifies both", async () => {
		const setter = new FakeSetter();
		const r = roster();
		const state = await applySelection(setter, "s", r, { model: "orchestrator", levels: [] }, { modelId: "gemini-4-neon", level: "xhigh" });
		expect(setter.calls).toEqual(["model=gemini-4-neon", "effort_x=xhigh"]);
		expect(state.model).toBe("gemini-4-neon");
		expect(state.level).toBe("xhigh");
	});

	test("is a no-op when the session already runs the target", async () => {
		const setter = new FakeSetter();
		await applySelection(setter, "s", roster(), { model: "gemini-4-neon", level: "xhigh", levels: [{ value: "xhigh", name: "x" }] }, { modelId: "gemini-4-neon", level: "xhigh" });
		expect(setter.calls).toEqual([]);
	});

	test("rejects a level the model does not offer, without touching the runtime", async () => {
		const setter = new FakeSetter();
		const error = await applySelection(setter, "s", roster(), {}, { modelId: "gemini-4-neon", level: "max" }).catch(e => e);
		expect(error).toBeInstanceOf(AgyError);
		expect(error.kind).toBe("model-selection");
		expect(error.message).toContain("Offered: low, high, xhigh");
		expect(setter.calls).toEqual([]);
	});

	test("never falls back when the runtime reports another model", async () => {
		const setter = new FakeSetter();
		setter.misreportModel = "orchestrator";
		const error = await applySelection(setter, "s", roster(), { model: "x" }, { modelId: "gemini-4-neon" }).catch(e => e);
		expect(error.kind).toBe("model-selection");
		expect(error.message).toContain('did not confirm model "gemini-4-neon"');
	});

	test("wraps runtime rejections with the runtime's message", async () => {
		const setter = new FakeSetter();
		const r = roster();
		r.models.push({ id: "ghost", name: "Ghost", selectable: "verified", offered: true, variants: [], levels: [] });
		const error = await applySelection(setter, "s", r, {}, { modelId: "ghost" }).catch(e => e);
		expect(error.kind).toBe("model-selection");
		expect(error.message).toContain("Unknown model ID: ghost");
	});

	test("refuses models missing from, no longer offered by, or rejected in the roster", async () => {
		const setter = new FakeSetter();
		const r = roster();
		expect((await applySelection(setter, "s", r, {}, { modelId: "nope" }).catch(e => e)).message).toContain("not in the Antigravity roster");
		const first = r.models[0];
		if (first) first.offered = false;
		expect((await applySelection(setter, "s", r, {}, { modelId: "fam/a:1" }).catch(e => e)).message).toContain("no longer offers");
		expect((await applySelection(setter, "s", undefined, {}, { modelId: "x" }).catch(e => e)).message).toContain("/antigravity refresh");
		expect(setter.calls).toEqual([]);
	});

	test("refuses a level on a model without reasoning levels", async () => {
		const setter = new FakeSetter();
		const error = await applySelection(setter, "s", roster(), { model: "gemini-4-neon" }, { modelId: "orchestrator", level: "high" }).catch(e => e);
		expect(error.kind).toBe("model-selection");
		expect(setter.calls).toEqual([]);
	});
});
