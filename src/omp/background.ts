/**
 * Antigravity's background work as OMP background jobs.
 *
 * Antigravity keeps a turn open while work it started runs (backgrounded commands, CI watchers,
 * subagents). Once it has waited quietly for a while, the OMP reply ends there, like an OMP agent
 * that started background jobs: each running Antigravity tool becomes an OMP job (`ctx.startAsyncJob`),
 * so the job list, `proc://` and the host's waiting view show what it waits on. The first job to
 * finish while nothing is attached wakes OMP (its result is delivered like any job's), and the next
 * reply continues the same Antigravity turn. Jobs that end otherwise (while a reply is streaming, or
 * after another one already woke OMP) are cancelled first, so OMP delivers nothing for them.
 * Cancelling one of these jobs in OMP cancels the Antigravity turn.
 */

import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { TurnActivity } from "../sessions/turn.ts";

export type JobHost = Pick<ExtensionContext, "startAsyncJob" | "cancelAsyncJob">;

interface Job {
	id: string;
	/** `undefined`: end without a delivery. */
	settle(result: string | undefined): void;
}

const OUTPUT_MAX = 4_000;
const WATCH = "\u0000watch";

function clip(text: string): string {
	return text.length > OUTPUT_MAX ? `${text.slice(0, OUTPUT_MAX)}… [${text.length - OUTPUT_MAX} more characters]` : text;
}

export class BackgroundWait {
	readonly #host: JobHost;
	readonly #onCancelled: () => void;
	readonly #jobs = new Map<string, Job>();
	/** No OMP reply is streaming this turn. */
	#detached = false;
	/** A delivered job result is on its way to wake OMP. */
	#waking = false;

	constructor(host: JobHost, onCancelled: () => void) {
		this.#host = host;
		this.#onCancelled = onCancelled;
	}

	/** The reply ended while these tools run: show them as jobs and wait for the first to finish. */
	detach(running: ReadonlyArray<{ id: string; title: string }>): void {
		this.#detached = true;
		this.#waking = false;
		for (const tool of running) this.#track(tool.id, tool.title);
		// Work without a running call (subagents, workflows, timers): one job for "until it continues".
		if (this.#jobs.size === 0) this.#track(WATCH, "Antigravity: background work");
	}

	/** A reply streams the turn again. */
	attach(): void {
		this.#detached = false;
		this.#waking = false;
		this.#end(WATCH, undefined);
	}

	activity(event: TurnActivity): void {
		switch (event.kind) {
			case "tool-start":
				if (this.#detached) this.#track(event.id, event.title);
				return;
			case "tool-end":
				this.#end(event.id, `${event.title} ${event.status === "failed" ? "failed" : "finished"}.${event.output ? `\n\n${clip(event.output)}` : ""}`);
				return;
			case "output":
				if (this.#jobs.has(WATCH)) this.#end(WATCH, "Antigravity continued.");
				return;
		}
	}

	/** The Antigravity turn ended: wake OMP once to show the rest (no `note`: nothing to show), end every other job quietly. */
	finished(note: string | undefined): void {
		const first = this.#jobs.keys().next().value;
		for (const key of [...this.#jobs.keys()]) this.#end(key, key === first ? note : undefined);
	}

	/** During steering the next reply is already queued; track the command without a second wake. */
	trackCommand(id: string, title: string): string | undefined {
		this.#track(id, title);
		return this.#jobs.get(id)?.id;
	}

	#track(key: string, title: string): void {
		if (this.#jobs.has(key) || !this.#host.startAsyncJob) return;
		let settled = false;
		let ours = false;
		const { promise, resolve } = Promise.withResolvers<string>();
		let jobId: string;
		try {
			jobId = this.#host.startAsyncJob(title, job => {
				job.signal.addEventListener(
					"abort",
					() => {
						if (!ours && !job.isShutdown()) this.#onCancelled();
						resolve("");
					},
					{ once: true },
				);
				return promise;
			});
		} catch {
			// At the session's running-job limit: the turn still continues, just without this job.
			return;
		}
		this.#jobs.set(key, {
			id: jobId,
			settle: result => {
				if (settled) return;
				settled = true;
				if (result === undefined) {
					ours = true;
					this.#host.cancelAsyncJob(jobId);
					resolve("");
				} else {
					resolve(result);
				}
			},
		});
	}

	#end(key: string, result: string | undefined): void {
		const job = this.#jobs.get(key);
		if (!job) return;
		this.#jobs.delete(key);
		// Exactly one delivery wakes OMP; everything else ends without one.
		const deliver = result !== undefined && this.#detached && !this.#waking;
		if (deliver) this.#waking = true;
		job.settle(deliver ? result : undefined);
	}
}
