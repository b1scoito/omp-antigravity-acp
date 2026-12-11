import { appendFileSync, chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type DiagnosticCategory, redactPayload, scrubSecrets } from "./redact.ts";

export type TrafficDirection = "out" | "in";

export interface TrafficRecord {
	direction: TrafficDirection;
	/** request | notification | response | error-response | invalid */
	type: string;
	method?: string;
	id?: number | string;
	bytes: number;
	payload?: unknown;
	note?: string;
}

/** Receives protocol traffic and runtime diagnostics; the no-op default keeps the hot path free. */
export interface DiagnosticSink {
	readonly enabled: boolean;
	traffic(processKey: string, record: TrafficRecord): void;
	stderr(processKey: string, line: string): void;
	event(name: string, fields: Record<string, unknown>): void;
}

export const NULL_SINK: DiagnosticSink = {
	enabled: false,
	traffic() {},
	stderr() {},
	event() {},
};

const MAX_LOG_BYTES = 32 * 1024 * 1024;

/**
 * Opt-in JSONL protocol log. Disabled unless `diagnostics.protocolLog` is set; payloads are redacted
 * per enabled category, secrets always. Files are created 0600 in a 0700 directory.
 */
export class JsonlDiagnosticSink implements DiagnosticSink {
	readonly enabled = true;
	readonly path: string;
	readonly #allow: ReadonlySet<DiagnosticCategory>;
	#bytes = 0;
	#capped = false;

	constructor(directory: string, categories: readonly DiagnosticCategory[]) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		this.path = join(directory, `protocol-${stamp}-${process.pid}.jsonl`);
		this.#allow = new Set(categories);
		appendFileSync(this.path, "", { mode: 0o600 });
		chmodSync(this.path, 0o600);
		this.#bytes = statSync(this.path).size;
	}

	traffic(processKey: string, record: TrafficRecord): void {
		if (!this.#allow.has("protocol")) return;
		const payload = record.payload === undefined ? undefined : redactPayload(record.method, record.payload, this.#allow);
		this.#write({ kind: "traffic", process: processKey, ...record, payload });
	}

	stderr(processKey: string, line: string): void {
		if (!this.#allow.has("stderr")) return;
		this.#write({ kind: "stderr", process: processKey, line: scrubSecrets(line) });
	}

	event(name: string, fields: Record<string, unknown>): void {
		this.#write({ kind: "event", name, ...(redactPayload(undefined, fields, this.#allow) as Record<string, unknown>) });
	}

	/** Diagnostics never break the session: a failing write disables the log. */
	#write(entry: Record<string, unknown>): void {
		if (this.#capped) return;
		try {
			const line = `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`;
			if (this.#bytes + line.length > MAX_LOG_BYTES) {
				this.#capped = true;
				appendFileSync(this.path, `${JSON.stringify({ t: new Date().toISOString(), kind: "capped", maxBytes: MAX_LOG_BYTES })}\n`);
				return;
			}
			this.#bytes += line.length;
			appendFileSync(this.path, line);
		} catch {
			this.#capped = true;
		}
	}
}
