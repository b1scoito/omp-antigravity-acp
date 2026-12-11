/**
 * The Antigravity logo as the `agy` provider's mark in OMP's pickers (`/model`, `/login`). Provider
 * marks come from `providerIcons` in models.yml; the logo is set there once, through OMP's own icon
 * API, and never over an icon the user chose (or reset afterwards).
 */

import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { saveProviderIcon } from "@oh-my-pi/pi-coding-agent/config/provider-icons";
import { isRecord } from "../util/guards.ts";
import { PROVIDER_ID } from "./ids.ts";

/** The Antigravity logo OMP's terminal ships (also used by OMP's built-in Antigravity provider). */
export const ANTIGRAVITY_ICON = "provider:google-antigravity";
const APPLIED_FLAG = "provider-icon-applied";

/** Whether models.yml text already names an icon for `provider`. */
export function hasProviderIcon(modelsYaml: string, provider: string): boolean {
	const parsed: unknown = Bun.YAML.parse(modelsYaml);
	return isRecord(parsed) && isRecord(parsed.providerIcons) && parsed.providerIcons[provider] !== undefined;
}

export function applyProviderIcon(ctx: ExtensionContext, stateDir: string): void {
	if (!ctx.hasUI) return;
	const flag = join(stateDir, APPLIED_FLAG);
	void (async () => {
		if (await Bun.file(flag).exists()) return;
		const modelsPath = ctx.modelRegistry.modelsConfigPath();
		const models = Bun.file(modelsPath);
		if (!((await models.exists()) && hasProviderIcon(await models.text(), PROVIDER_ID))) {
			await saveProviderIcon(modelsPath, PROVIDER_ID, { kind: "icon", name: ANTIGRAVITY_ICON });
		}
		await Bun.write(flag, `${new Date().toISOString()}\n`);
	})().catch(() => {
		// Cosmetic: the provider's initials show instead.
	});
}
