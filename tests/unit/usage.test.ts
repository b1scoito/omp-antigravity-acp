import { describe, expect, test } from "bun:test";
import { usageReport } from "../../src/omp/usage.ts";

describe("agy usage", () => {
	test("each model group's five-hour and weekly limits become OMP usage limits", () => {
		const raw = {
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.96, reset_time: "2026-12-18T18:28:30Z" },
								{ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-11T23:28:30Z" },
							],
						},
						{ name: "Claude and GPT models", buckets: [{ id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 }] },
					],
				},
			},
		};
		const report = usageReport(raw, 1);
		expect(report?.limits.map(l => [l.id, l.label, l.window?.durationMs, l.amount.usedFraction])).toEqual([
			["gemini-weekly", "Gemini Models · Weekly", 7 * 24 * 3600 * 1000, expect.closeTo(0.04, 5)],
			["gemini-5h", "Gemini Models · 5 Hour", 5 * 3600 * 1000, 0.75],
			["3p-5h", "Claude and GPT models · 5 Hour", 5 * 3600 * 1000, 0],
		]);
		expect(report?.limits[1]?.window?.resetsAt).toBe(Date.parse("2026-12-11T23:28:30Z"));
		expect(report?.limits[2]?.window?.resetsAt).toBeUndefined();
		expect(report?.limits[0]?.scope).toMatchObject({ provider: "agy", sharedGroup: "Gemini Models" });
	});

	test("output that is not a usage report gives no report", () => {
		expect(usageReport({ status: "ERROR" })).toBeUndefined();
		expect(usageReport(null)).toBeUndefined();
	});
});
