/**
 * ACP finishes invoke_subagent when agy launches a worker, not when it finishes its work.
 * Observe only children identified by this conversation's local roster. The OMP agents below
 * are monitors: they never send prompts, run a tool or wake the parent with a second result.
 */
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAgentRunContext, ExtensionAgentStarted, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionUpdate } from "../acp/types.ts";
import { scrubSecrets } from "../diagnostics/redact.ts";
import { isRecord } from "../util/guards.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = "antigravity-workers";
const MAX_BYTES = 64 * 1024;
const DISCOVERY_MS = 15_000;
const MISSING_MS = 30_000;

type Host = Pick<ExtensionContext, "startAgent"> & { ui: Pick<ExtensionContext["ui"], "setStatus" | "notify"> };
interface Monitor {
	role: string;
	activity: string;
	logStamp?: string;
	missingSince?: number;
	agent?: ExtensionAgentRunContext;
	handle?: ExtensionAgentStarted;
}

/** Never follow an agent-provided URI. Read a bounded, complete local record or wait for the next update. */
function lastRecord(path: string, monitor?: Monitor): Record<string, unknown> | undefined {
	try {
		if (realpathSync(path) !== path) return undefined;
		const stat = statSync(path);
		if (!stat.isFile() || !stat.size) return undefined;
		const stamp = `${stat.mtimeMs}:${stat.size}`;
		if (monitor?.logStamp === stamp) return undefined;
		const fd = openSync(path, "r");
		try {
			const length = Math.min(stat.size, MAX_BYTES);
			const bytes = Buffer.allocUnsafe(length);
			if (readSync(fd, bytes, 0, length, stat.size - length) !== length) return undefined;
			const text = bytes.toString("utf8").trimEnd();
			const start = path.endsWith(".jsonl") ? text.lastIndexOf("\n") + 1 : 0;
			if (stat.size > length && start === 0) return undefined;
			const row: unknown = JSON.parse(text.slice(start));
			if (!isRecord(row)) return undefined;
			if (monitor) monitor.logStamp = stamp;
			return row;
		} finally {
			closeSync(fd);
		}
	} catch {
		// The CLI creates and updates these files concurrently. Missing data isn't a completion.
		return undefined;
	}
}

function label(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return scrubSecrets(Bun.stripANSI(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 80) || undefined;
}

export class WorkerMonitors {
	readonly #host: Host;
	readonly #brain: string;
	readonly #dir: string;
	readonly #seen = new Set<string>();
	readonly #active = new Map<string, Monitor>();
	#timer?: Timer;
	#discoverUntil = 0;
	#closed = false;
	#status: string | undefined;

	constructor(host: Host, parent: string, brain = join(homedir(), ".gemini", "antigravity-cli", "brain")) {
		this.#host = host;
		this.#brain = brain;
		this.#dir = join(brain, parent, ".system_generated", "subagents");
		// A restarted CLI can leave ALIVE descriptors behind. Never claim them as new launches.
		if (!UUID.test(parent)) this.#closed = true;
		else for (const id of this.#children()) this.#seen.add(id);
	}

	#children(): string[] {
		try {
			if (realpathSync(this.#dir) !== this.#dir) return [];
			return readdirSync(this.#dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(id => UUID.test(id));
		} catch {
			return [];
		}
	}

	get count(): number {
		return this.#active.size;
	}

	summary(): string[] {
		return Array.from(this.#active, ([id, worker]) => `${worker.role} (${id.slice(0, 8)}): ${worker.activity}`);
	}

	update(event: SessionUpdate): void {
		if (this.#closed || (event.sessionUpdate !== "tool_call" && event.sessionUpdate !== "tool_call_update")) return;
		if (event.name !== "invoke_subagent" && event.name !== "swarm" && event.name !== "manage_subagents") return;
		if (event.status === "failed") return;
		this.#discoverUntil = Date.now() + DISCOVERY_MS;
		this.refresh();
		this.#timer ??= setInterval(() => this.refresh(), 1000);
		this.#timer.unref();
	}

	refresh(): void {
		if (this.#closed) return;
		if (Date.now() < this.#discoverUntil) {
			for (const id of this.#children()) {
				if (this.#seen.has(id)) continue;
				const descriptor = lastRecord(join(this.#dir, `${id}.json`));
				if (descriptor?.conversationId !== id || descriptor.state !== "SUBAGENT_STATE_ALIVE" || !isRecord(descriptor.subagentDescriptor)) continue;
				this.#seen.add(id);
				const role = label(descriptor.subagentDescriptor.role) ?? `Worker ${id.slice(0, 8)}`;
				const monitor: Monitor = { role, activity: "Started by Antigravity" };
				this.#active.set(id, monitor);
				void this.#register(id, monitor);
			}
		}
		for (const [id, monitor] of this.#active) {
			const descriptor = lastRecord(join(this.#dir, `${id}.json`));
			if (descriptor?.conversationId !== id) {
				monitor.missingSince ??= Date.now();
				if (Date.now() - monitor.missingSince < MISSING_MS) continue;
				this.#active.delete(id);
				void monitor.handle?.close();
				this.#host.ui.notify(`Lost track of ${monitor.role}. Check Antigravity before starting a replacement.`, "warning");
				continue;
			}
			monitor.missingSince = undefined;
			const step = lastRecord(join(this.#brain, id, ".system_generated", "logs", "transcript.jsonl"), monitor);
			const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
			// ALIVE also means an idle child can receive messages. A final assistant response
			// without a tool call ends this run; a completed individual tool never does.
			const answered = step?.type === "PLANNER_RESPONSE" && step.status === "DONE" && !calls.length && typeof step.content === "string" && step.content.trim();
			if (answered || (typeof descriptor.state === "string" && descriptor.state !== "SUBAGENT_STATE_ALIVE")) {
				this.#active.delete(id);
				void monitor.handle?.close();
				continue;
			}
			if (!step || typeof step.step_index !== "number") continue;
			const tool = isRecord(calls[0]) ? label(calls[0].name) : undefined;
			const activity = `Step ${step.step_index} · ${tool ?? label(step.type)?.toLowerCase().replaceAll("_", " ") ?? "working"}`;
			if (activity === monitor.activity) continue;
			monitor.activity = activity;
			monitor.agent?.setActivity(activity);
		}
		const status = this.#active.size ? `Antigravity workers: ${this.#active.size}` : undefined;
		if (status !== this.#status) {
			this.#status = status;
			this.#host.ui.setStatus(KEY, status);
		}
		if (!this.#active.size && Date.now() >= this.#discoverUntil) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	async #register(id: string, monitor: Monitor): Promise<void> {
		if (!this.#host.startAgent) return;
		try {
			const handle = await this.#host.startAgent({
				name: `Agy-${monitor.role}`, agent: "antigravity", description: `${monitor.role} (monitor only)`,
			}, agent => {
				monitor.agent = agent;
				agent.setActivity(monitor.activity);
				// close() cancels only the monitor job, suppressing delivery of a second result.
				const stopped = Promise.withResolvers<string>();
				const stop = () => {
					stopped.resolve("");
					if (!agent.isShutdown() && this.#active.has(id)) {
						this.#host.ui.notify(`Stopped monitoring ${monitor.role}. The Antigravity worker may still be running.`, "warning");
					}
				};
				if (agent.signal.aborted) stop();
				else agent.signal.addEventListener("abort", stop, { once: true });
				return stopped.promise;
			});
			monitor.handle = handle;
			if (!this.#active.has(id)) await handle.close();
		} catch {
			// The job cap can prevent registering a monitor; the status count still includes it.
			if (this.#active.has(id)) this.#host.ui.notify(`Antigravity started ${monitor.role}, but OMP could not register its monitor. Do not launch it again.`, "warning");
		}
	}

	close(): void {
		this.#closed = true;
		clearInterval(this.#timer);
		const workers = [...this.#active.values()];
		this.#active.clear();
		for (const worker of workers) void worker.handle?.close();
		if (this.#status) this.#host.ui.setStatus(KEY, undefined);
	}
}
