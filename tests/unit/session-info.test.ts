import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { syncSessionInfo } from "../../src/omp/session-info.ts";
import type { ExtensionState } from "../../src/omp/state.ts";
import type { LiveSession } from "../../src/sessions/manager.ts";

function fixture(name: string | undefined, plan: "active" | "inactive" = "inactive") {
	const statuses: Array<string | undefined> = [];
	const names: string[] = [];
	const modeRequests: unknown[] = [];
	let sessionName = name;
	const ctx = {
		ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
		sessionModes: { getState: () => ({ plan: { status: plan } }), set: async (request: unknown) => (modeRequests.push(request), { ok: true }) },
	} as unknown as ExtensionContext;
	const api = {
		getSessionName: () => sessionName,
		setSessionName: async (value: string) => {
			sessionName = value;
			names.push(value);
		},
	} as unknown as ExtensionAPI;
	const state = {
		contexts: new Map([["omp", ctx]]),
		apis: new Map([["omp", api]]),
		titles: new Map<string, string>(),
		roster: { roster: { modes: [{ value: "plan", name: "Plan" }] } },
	} as unknown as ExtensionState;
	const session = (title: string | undefined, mode: string) => ({ ompSessionId: "omp", title, state: { mode } }) as unknown as LiveSession;
	return { state, session, statuses, names, modeRequests };
}

describe("Antigravity session info on OMP surfaces", () => {
	test("Antigravity's title names an unnamed OMP session and follows later titles", () => {
		const f = fixture(undefined);
		syncSessionInfo(f.state, f.session("Fix CI", "default"));
		syncSessionInfo(f.state, f.session("Fix CI on Windows", "default"));
		expect(f.names).toEqual(["Fix CI", "Fix CI on Windows"]);
	});

	test("a worker's conversation title and mode do not replace OMP's agent identity", () => {
		const f = fixture(undefined);
		Object.assign(f.state.contexts.get("omp")!, { agent: { kind: "sub" } });
		syncSessionInfo(f.state, f.session("Fix CI", "plan"));
		expect(f.names).toEqual([]);
		expect(f.statuses).toEqual([]);
	});

	test("a name the user gave the session is kept", () => {
		const f = fixture("my name");
		syncSessionInfo(f.state, f.session("Fix CI", "default"));
		expect(f.names).toEqual([]);
	});

	test("a non-default Antigravity mode shows in the footer, without switching OMP's own modes", () => {
		const f = fixture("n");
		syncSessionInfo(f.state, f.session(undefined, "plan"));
		expect(f.statuses.at(-1)).toBe("Antigravity: Plan");
		syncSessionInfo(f.state, f.session(undefined, "default"));
		expect(f.statuses.at(-1)).toBeUndefined();
		expect(f.modeRequests).toEqual([]);
	});
});
