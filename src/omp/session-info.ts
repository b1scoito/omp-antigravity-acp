/**
 * Antigravity's conversation state on OMP's native surfaces: its title as the OMP session name (until
 * the user names the session) and its mode as a footer status item. OMP's plan mode switches
 * Antigravity's (index.ts); Antigravity entering plan mode by itself shows here only, because OMP's
 * plan mode would add its own plan workflow (plan file, decision reminders) for OMP's tools.
 */

import type { LiveSession } from "../sessions/manager.ts";
import type { ExtensionState } from "./state.ts";

export const STATUS_KEY = "antigravity";

export function syncSessionInfo(state: ExtensionState, session: LiveSession): void {
	const id = session.ompSessionId;
	const ctx = state.contexts.get(id);
	// Agent Hub owns the worker name; a conversation title is not a new assignment.
	if (ctx?.agent?.kind === "sub") return;
	const mode = session.state.mode;

	const label = state.roster.roster?.modes.find(m => m.value === mode)?.name ?? mode;
	ctx?.ui.setStatus(STATUS_KEY, mode && mode !== "default" ? `Antigravity: ${label}` : undefined);

	const api = state.apis.get(id);
	if (api && session.title) {
		const current = api.getSessionName();
		if ((!current || current === state.titles.get(id)) && current !== session.title) {
			state.titles.set(id, session.title);
			void api.setSessionName(session.title).catch(() => {
				// Naming is cosmetic; OMP keeps its own name.
			});
		}
	}

}
