/**
 * A running turn's output between two OMP messages (after a reply ended while Antigravity waits on
 * its background work, or was steered), replayed in order into the message it continues in.
 */

import type { ToolEvent, TurnSink } from "./turn.ts";

export class TurnBuffer implements TurnSink {
	readonly #events: Array<(sink: TurnSink) => void> = [];
	#output = false;

	/** Something a reply would show: text or a tool call (an empty reply is a failure in OMP). */
	get hasOutput(): boolean {
		return this.#output;
	}

	text(delta: string, messageId: string | undefined): void {
		if (delta.trim()) this.#output = true;
		this.#events.push(sink => sink.text(delta, messageId));
	}

	thinking(delta: string, messageId: string | undefined): void {
		this.#events.push(sink => sink.thinking(delta, messageId));
	}

	tool(event: ToolEvent): void {
		this.#output = true;
		this.#events.push(sink => sink.tool(event));
	}

	/** Nothing is working in OMP between messages: progress lines are not kept. */
	status(): void {}

	replay(sink: TurnSink): void {
		this.#output = false;
		for (const event of this.#events.splice(0)) event(sink);
	}
}
