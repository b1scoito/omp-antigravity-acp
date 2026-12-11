/**
 * Antigravity's account quotas in OMP's usage views (`/usage`, `omp usage`, the status-line quota):
 * `agy usage --json` is the official CLI's own report (it contacts Google like `agy` does; this
 * extension makes no request itself). Each model group has a five-hour and a weekly limit.
 */

import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { isRecord } from "../util/guards.ts";
import { PROVIDER_ID } from "./ids.ts";

const WINDOWS: Record<string, { label: string; durationMs: number }> = {
	"5h": { label: "5 Hour", durationMs: 5 * 60 * 60 * 1000 },
	weekly: { label: "Weekly", durationMs: 7 * 24 * 60 * 60 * 1000 },
};

const USAGE_TIMEOUT_MS = 20_000;

/** The limits of an `agy usage --json` report; undefined when it is not one. */
export function usageReport(raw: unknown, now = Date.now()): UsageReport | undefined {
	const data = isRecord(raw) && isRecord(raw.command) && isRecord(raw.command.data) ? raw.command.data : undefined;
	if (!data || !Array.isArray(data.groups)) return undefined;
	const limits: UsageLimit[] = [];
	for (const group of data.groups) {
		if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.buckets)) continue;
		for (const bucket of group.buckets) {
			if (!isRecord(bucket) || typeof bucket.id !== "string" || typeof bucket.remaining_fraction !== "number") continue;
			const windowId = typeof bucket.window === "string" ? bucket.window : bucket.id;
			const known = WINDOWS[windowId];
			const resetsAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
			const remaining = Math.min(1, Math.max(0, bucket.remaining_fraction));
			limits.push({
				id: bucket.id,
				label: `${group.name} · ${known?.label ?? (typeof bucket.name === "string" ? bucket.name : windowId)}`,
				scope: { provider: PROVIDER_ID, windowId, sharedGroup: group.name },
				window: {
					id: windowId,
					label: known?.label ?? windowId,
					...(known ? { durationMs: known.durationMs } : {}),
					...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
				},
				amount: { usedFraction: 1 - remaining, remainingFraction: remaining, unit: "percent" },
				...(typeof bucket.description === "string" ? { notes: [bucket.description] } : {}),
			});
		}
	}
	return { provider: PROVIDER_ID, fetchedAt: now, limits, ...(typeof data.description === "string" ? { notes: [data.description] } : {}) };
}

/** `run` executes `agy usage --json` and resolves its stdout (undefined when it failed). */
export function agyUsageProvider(run: (args: string[], timeoutMs: number) => Promise<string | undefined>): UsageProvider {
	return {
		id: PROVIDER_ID,
		cacheVersion: 1,
		async fetchUsage() {
			const stdout = await run(["usage", "--json"], USAGE_TIMEOUT_MS);
			if (!stdout) return null;
			try {
				return usageReport(JSON.parse(stdout)) ?? null;
			} catch {
				return null;
			}
		},
	};
}
