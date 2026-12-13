/** Read newly completed model responses, not just whichever tool output happened to land last. */
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { calculateUsageCost, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { scrubSecrets } from "../diagnostics/redact.ts";
import type { Roster } from "../models/roster.ts";
import { isRecord } from "../util/guards.ts";
import { API_ID, PROVIDER_ID } from "./ids.ts";
import { commandExitCode } from "./tools.ts";
import { emptyUsage } from "./writer.ts";

const PAGE = 256 * 1024;
const REPORT_LIMIT = 16_000;

export function label(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return scrubSecrets(Bun.stripANSI(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 80) || undefined;
}

/** A tool receipt, message to another worker or a partial model response is not a final report. */
export function finalReport(step: Record<string, unknown>): string | undefined {
	if (step.type !== "PLANNER_RESPONSE" || step.status !== "DONE" || typeof step.content !== "string") return undefined;
	if (step.source !== undefined && step.source !== "MODEL") return undefined;
	if (step.tool_calls !== undefined && (!Array.isArray(step.tool_calls) || step.tool_calls.length)) return undefined;
	const text = scrubSecrets(Bun.stripANSI(step.content)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
	return text.length > REPORT_LIMIT ? `${text.slice(0, REPORT_LIMIT)}…` : text || undefined;
}

function tokens(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function response(step: Record<string, unknown>, index: number, report: string | undefined, roster?: Roster): AssistantMessage | undefined {
	const content: AssistantMessage["content"] = [];
	if (report) content.push({ type: "text", text: report });
	if (Array.isArray(step.tool_calls)) {
		for (const raw of step.tool_calls) {
			if (!isRecord(raw)) continue;
			const name = label(raw.name);
			if (!name) continue;
			// No call IDs in the worker log. Keep only the operation and display intent.
			const intent = isRecord(raw.args) ? label(raw.args.toolSummary) : undefined;
			const call: ToolCall = { type: "toolCall", id: `agy-${index}-${content.length}`, name, arguments: intent ? { i: intent } : {}, intent };
			Object.defineProperty(call, kCursorExecResolved, { value: true });
			content.push(call);
		}
	}
	if (!content.length) return undefined;
	const model = label(step.model) ?? "";
	const created = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
	const timestamp = Number.isFinite(created) ? created : Date.now();
	const usage = emptyUsage();
	usage.input = tokens(step.input_tokens);
	usage.output = tokens(step.output_tokens);
	usage.cacheRead = tokens(step.cache_read_tokens);
	usage.cacheWrite = tokens(step.cache_write_tokens);
	usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	// Variant names are opaque. Only the runtime's roster can map them to a priced family.
	const family = roster?.models.find(m => m.variants.some(variant => variant.id === model));
	const price = getBundledModel("antigravity-cli", family?.id ?? model)?.cost;
	if (price) calculateUsageCost(price, usage, timestamp);
	return { role: "assistant", api: API_ID, provider: PROVIDER_ID, model, usage, timestamp, content, stopReason: "stop" };
}

type WorkerMessage = AssistantMessage | ToolResultMessage;

/** Only an adjacent, timestamped receipt for one call is unambiguous. No command output or message body. */
function receipt(row: Record<string, unknown>, call: ToolCall): ToolResultMessage | undefined {
	if (typeof row.content !== "string") return undefined;
	const header = /^Created At: [^\n]+\nCompleted At: ([^\n]+)\n/.exec(row.content);
	if (!header) return undefined;
	const timestamp = Date.parse(header[1] ?? "");
	if (!Number.isFinite(timestamp)) return undefined;
	const body = row.content.slice(header[0].length);
	const exit = call.name === "run_command" ? commandExitCode(body) : undefined;
	if (call.name === "run_command" && exit === undefined) return undefined;
	const sent = call.name === "send_message" && /^Message sent\b/.test(body);
	const summary = exit !== undefined ? `Command exited with code ${exit}.` : sent ? "Message sent" : undefined;
	return {
		role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp,
		content: summary ? [{ type: "text", text: summary }] : [],
		isError: exit !== undefined ? exit !== 0 : row.status !== "DONE",
	};
}

export class WorkerLog {
	#offset = 0;
	#step = -1;
	#pending?: ToolCall;
	#stamp?: string;
	#inode?: number;
	#skipLine = false;
	activity = "Started by Antigravity";
	answered = false;

	/** One bounded page per tick. A replaced or truncated file may repeat an already seen prefix. */
	read(path: string, roster?: Roster): WorkerMessage[] {
		const messages: WorkerMessage[] = [];
		let fd: number | undefined;
		try {
			if (realpathSync(path) !== path) return messages;
			const stat = statSync(path);
			if (!stat.isFile() || !stat.size) return messages;
			const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
			if (stamp === this.#stamp) return messages;
			if (stat.ino !== this.#inode || stat.size <= this.#offset) {
				this.#offset = 0;
				this.#skipLine = false;
				this.#inode = stat.ino;
			}
			const length = Math.min(PAGE, stat.size - this.#offset);
			const data = Buffer.allocUnsafe(length);
			fd = openSync(path, "r");
			if (readSync(fd, data, 0, length, this.#offset) !== length) return messages;
			const eof = this.#offset + length === stat.size;
			let start = 0;
			while (start < length) {
				const nl = data.indexOf(10, start);
				if (nl < 0 && !eof) {
					// Retry a split row from its start. Skip a row larger than the safety bound.
					if (start === 0) {
						this.#skipLine = true;
						start = length;
					}
					break;
				}
				if (!this.#skipLine) this.#accept(data.toString("utf8", start, nl < 0 ? length : nl), messages, roster);
				if (nl < 0) break; // The writer may still be appending to the final row.
				this.#skipLine = false;
				start = nl + 1;
			}
			this.#offset += start;
			this.#stamp = eof ? stamp : undefined;
		} catch {
			// The log may not exist yet, or be rotated as the CLI writes it.
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		return messages;
	}

	#accept(line: string, messages: WorkerMessage[], roster?: Roster): void {
		let row: unknown;
		try { row = JSON.parse(line); } catch { return; }
		if (!isRecord(row) || (row.source !== undefined && row.source !== "MODEL")) return;
		const index = row.step_index;
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index <= this.#step) return;
		if (row.type === "GENERIC" && index === this.#step + 1 && this.#pending && (row.status === "DONE" || row.status === "FAILED")) {
			const result = receipt(row, this.#pending);
			if (result) {
				messages.push(result);
				this.#pending = undefined;
			}
			return;
		}
		if (row.type !== "PLANNER_RESPONSE" || row.status !== "DONE") return;
		const report = finalReport(row);
		const message = response(row, index, report, roster);
		if (!message) return;
		this.#step = index;
		messages.push(message);
		this.answered = !!report;
		const call = message.content.find(block => block.type === "toolCall");
		this.#pending = Array.isArray(row.tool_calls) && row.tool_calls.length === 1 ? call : undefined;
		this.activity = call ? `Step ${index} · ${call.name}${call.intent ? ` · ${call.intent}` : ""}` : `Step ${index} · Final reply`;
	}
}
