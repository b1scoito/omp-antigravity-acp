import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionResponse } from "../src/acp/types.ts";
import { type AgyConfig, DEFAULT_CONFIG } from "../src/config/schema.ts";
import { type DiagnosticSink, NULL_SINK } from "../src/diagnostics/logger.ts";
import { RosterStore } from "../src/models/store.ts";
import { type ManagerDeps, SessionManager } from "../src/sessions/manager.ts";
import type { PermissionAsker, ToolEvent, TurnSink } from "../src/sessions/turn.ts";

export const MOCK_AGENT = join(import.meta.dir, "fixtures", "mock-agent.ts");

export function tempDir(prefix = "agy-acp-test-"): { path: string; cleanup(): void } {
	const path = mkdtempSync(join(tmpdir(), prefix));
	return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

export function testConfig(overrides: Partial<AgyConfig> = {}, timeouts: Partial<AgyConfig["timeouts"]> = {}): AgyConfig {
	return {
		...DEFAULT_CONFIG,
		agyPath: process.execPath, // resolved but unused: commandOverride runs the mock
		...overrides,
		timeouts: { ...DEFAULT_CONFIG.timeouts, startupMs: 10_000, requestMs: 5_000, cancelGraceMs: 1_000, quietNoticeMs: 0, ...timeouts },
	};
}

export interface Harness {
	manager: SessionManager;
	roster: RosterStore;
	stateDir: string;
	errors: string[];
	cleanup(): Promise<void>;
}

export function harness(scenario: Record<string, unknown> = {}, diagnostics: DiagnosticSink = NULL_SINK, deps: Partial<ManagerDeps> = {}): Harness {
	const dir = tempDir();
	const roster = new RosterStore(dir.path);
	const errors: string[] = [];
	const manager = new SessionManager({
		clientVersion: "test",
		diagnostics,
		stateDir: dir.path,
		roster,
		recordError: error => errors.push(`${error.kind}: ${error.message}`),
		commandOverride: [process.execPath, MOCK_AGENT, JSON.stringify(scenario)],
		...deps,
	});
	return {
		manager,
		roster,
		stateDir: dir.path,
		errors,
		async cleanup() {
			await manager.shutdownAll();
			dir.cleanup();
		},
	};
}

/** TurnSink that records everything, in order. */
export class RecordingSink implements TurnSink {
	output = "";
	thought = "";
	readonly tools: ToolEvent[] = [];
	readonly statuses: Array<string | undefined> = [];
	readonly order: string[] = [];

	text(delta: string): void {
		this.output += delta;
		this.order.push(`text:${delta}`);
	}
	thinking(delta: string): void {
		this.thought += delta;
		this.order.push(`thinking:${delta}`);
	}
	tool(event: ToolEvent): void {
		this.tools.push(event);
		this.order.push(`tool:${event.phase}:${event.status}`);
	}
	status(text: string | undefined): void {
		this.statuses.push(text);
	}
}

export const denyAll: PermissionAsker = async () => ({ outcome: { outcome: "cancelled" } });

export function approve(optionKind: string): PermissionAsker {
	return async request => {
		const option = request.options.find(o => o.kind === optionKind);
		return option ? ({ outcome: { outcome: "selected", optionId: option.optionId } } satisfies RequestPermissionResponse) : { outcome: { outcome: "cancelled" } };
	};
}

export function pidAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
