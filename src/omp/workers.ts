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
import type { Roster } from "../models/roster.ts";
import { finalReport, label, WorkerLog } from "./worker-log.ts";
import { isRecord } from "../util/guards.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = "antigravity-workers";
const MAX_BYTES = 64 * 1024;
const DISCOVERY_MS = 15_000;
const MISSING_MS = 30_000;

type Host = Pick<ExtensionContext, "startAgent"> & { ui: Pick<ExtensionContext["ui"], "setStatus" | "notify"> };
interface Monitor {
	role: string;
	log: WorkerLog;
	registering: boolean;
	missingSince?: number;
	agent?: ExtensionAgentRunContext;
	handle?: ExtensionAgentStarted;
}

/** Never follow an agent-provided URI. Read a bounded, complete local record or wait for the next update. */
function lastRecord(path: string): Record<string, unknown> | undefined {
	try {
		if (realpathSync(path) !== path) return undefined;
		const stat = statSync(path);
		if (!stat.isFile() || !stat.size) return undefined;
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
			return row;
		} finally {
			closeSync(fd);
		}
	} catch {
		// The CLI creates and updates these files concurrently. Missing data isn't a completion.
		return undefined;
	}
}

function children(dir: string): string[] {
	try {
		if (realpathSync(dir) !== dir) return [];
		return readdirSync(dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(id => UUID.test(id));
	} catch {
		return [];
	}
}

function logPath(brain: string, id: string): string {
	return join(brain, id, ".system_generated", "logs", "transcript.jsonl");
}

const BRAIN = join(homedir(), ".gemini", "antigravity-cli", "brain");

/** Old monitors may have parked without a transcript. Read just the selected child's final reply. */
export async function showWorkerReport(ui: Pick<ExtensionContext["ui"], "select" | "notify">, parent: string, brain = BRAIN): Promise<void> {
	if (!UUID.test(parent)) return;
	const dir = join(brain, parent, ".system_generated", "subagents");
	const entries = children(dir).flatMap(id => {
		const d = lastRecord(join(dir, `${id}.json`));
		if (d?.conversationId !== id || !isRecord(d.subagentDescriptor)) return [];
		const role = label(d.subagentDescriptor.role) ?? "Worker";
		return [{ id, title: `${role} · ${id.slice(0, 8)}`, step: typeof d.spawnStepIndex === "number" ? d.spawnStepIndex : -1 }];
	}).sort((a, b) => b.step - a.step);
	if (!entries.length) return ui.notify("No local Antigravity workers for this conversation.", "info");
	const selected = await ui.select("Antigravity worker reports", entries.map(entry => entry.title));
	const entry = entries.find(e => e.title === selected);
	if (!entry) return;
	const step = lastRecord(logPath(brain, entry.id));
	const report = step && finalReport(step);
	ui.notify(`${entry.title}\n${report ?? "No final reply recorded. The worker may still be running."}`, "info");
}

export class WorkerMonitors {
	readonly #host: Host;
	readonly #brain: string;
	readonly #roster?: Roster;
	readonly #dir: string;
	readonly #seen = new Set<string>();
	readonly #active = new Map<string, Monitor>();
	#timer?: Timer;
	#discoverUntil = 0;
	#closed = false;
	#status: string | undefined;

	constructor(host: Host, parent: string, brain = BRAIN, roster?: Roster) {
		this.#roster = roster;
		this.#host = host;
		this.#brain = brain;
		this.#dir = join(brain, parent, ".system_generated", "subagents");
		// A restarted CLI can leave ALIVE descriptors behind. Never claim them as new launches.
		if (!UUID.test(parent)) this.#closed = true;
		else for (const id of children(this.#dir)) this.#seen.add(id);
	}

	get count(): number {
		return this.#active.size;
	}

	summary(): string[] {
		return Array.from(this.#active, ([id, worker]) => `${worker.role} (${id.slice(0, 8)}): ${worker.log.activity}`);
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
			for (const id of children(this.#dir)) {
				if (this.#seen.has(id)) continue;
				const descriptor = lastRecord(join(this.#dir, `${id}.json`));
				if (descriptor?.conversationId !== id || descriptor.state !== "SUBAGENT_STATE_ALIVE" || !isRecord(descriptor.subagentDescriptor)) continue;
				this.#seen.add(id);
				const role = label(descriptor.subagentDescriptor.role) ?? `Worker ${id.slice(0, 8)}`;
				const monitor: Monitor = { role, log: new WorkerLog(), registering: !!this.#host.startAgent };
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
			// startAgent opens the transcript asynchronously. Don't consume a fast worker's
			// last response before there is an agent to record it.
			if (monitor.registering && !monitor.agent) continue;
			this.#report(id, monitor);
			// ALIVE can mean idle. Flush the final reply before parking without a second delivery.
			if (monitor.log.answered || (typeof descriptor.state === "string" && descriptor.state !== "SUBAGENT_STATE_ALIVE")) {
				this.#active.delete(id);
				void monitor.handle?.close();
			}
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

	#report(id: string, monitor: Monitor, initial = false): void {
		const messages = monitor.log.read(logPath(this.#brain, id), this.#roster);
		if (!monitor.agent || monitor.agent.signal.aborted) return;
		if (messages.length) monitor.agent.append(messages);
		if (initial || messages.length) monitor.agent.setActivity(monitor.log.activity);
	}

	async #register(id: string, monitor: Monitor): Promise<void> {
		if (!this.#host.startAgent) return;
		try {
			const handle = await this.#host.startAgent({
				name: `Agy-${monitor.role}`, agent: "antigravity", description: `${monitor.role} (monitor only)`,
			}, agent => {
				monitor.agent = agent;
				if (this.#active.has(id)) this.#report(id, monitor, true);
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
		} finally {
			monitor.registering = false;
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
