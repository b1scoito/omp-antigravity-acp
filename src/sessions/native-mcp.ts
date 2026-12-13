/**
 * An MCP call stops at OMP's normal tool boundary. The HTTP request waits for the next
 * provider call, which carries the validated, permission-checked tool's real result.
 * No tool implementation, session registry or arbitrary dispatch API is exposed here.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { McpServer } from "../acp/types.ts";
import { isRecord } from "../util/guards.ts";

export const SERVER_NAME = "omp_native";
const HEADER = "X-OMP-Session";

interface Reply {
	content: ToolResultMessage["content"];
	isError: boolean;
}

export interface NativeRequest {
	call: ToolCall;
	answer(result: Reply): void;
}

function description(tool: Tool): string {
	// Models can know an older OMP schema. Name the current discriminator explicitly.
	const usage = tool.name === "todo" ? ' Use {"op":"view"} to inspect or {"op":"init","items":["first","second"]} to initialize.' : "";
	return `Native ${tool.name} in the current OMP session.${usage} ${tool.description}`;
}

function failure(text: string): Reply {
	return { content: [{ type: "text", text }], isError: true };
}

export class NativeMcp {
	readonly descriptor: McpServer;
	readonly #server: Bun.Server<undefined>;
	readonly #tools: readonly Tool[];
	readonly #expected = new Map<string, { name: string; args: unknown }>();
	readonly #early = new Set<{ name: string; args: unknown; wake(matched: boolean): void }>();
	readonly #pending = new Map<string, NativeRequest>();
	readonly #queue: NativeRequest[] = [];
	#wake?: () => void;
	#conversation?: string;

	constructor(tools: readonly Tool[]) {
		this.#tools = tools;
		const key = randomBytes(32).toString("hex");
		this.#server = Bun.serve({
			hostname: "127.0.0.1", port: 0, maxRequestBodySize: 4 * 1024 * 1024,
			fetch: async (request, server) => {
				if (request.method !== "POST") return new Response(null, { status: 405 });
				if (request.headers.has("origin") || request.headers.get(HEADER) !== key || new URL(request.url).pathname !== "/mcp") {
					return new Response(null, { status: 403 });
				}
				const message: unknown = await request.json().catch(() => undefined);
				if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return new Response(null, { status: 400 });
				const { id, method, params } = message;
				if (id === undefined) return new Response(null, { status: 202 });
				if (typeof id !== "number" && typeof id !== "string") return new Response(null, { status: 400 });
				const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
				switch (method) {
					case "initialize":
						return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: "1" } });
					case "ping": return reply({});
					case "tools/list":
						return reply({ tools: this.#tools.map(tool => ({
							name: `omp_${tool.name}`, inputSchema: tool.parameters,
							description: description(tool),
						})) });
					case "tools/call":
						server.timeout(request, 0); // A real OMP wait or approval can take minutes.
						return reply(await this.#call(params, request.signal));
					default: return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
				}
			},
		});
		this.#server.unref();
		this.descriptor = { type: "http", name: SERVER_NAME, url: `http://127.0.0.1:${this.#server.port}/mcp`, headers: [{ name: HEADER, value: key }] };
	}

	/** Match the ACP announcement, not just an authenticated HTTP client. One grant per call. */
	observe(id: string, input: unknown, ended: boolean): boolean {
		if (!isRecord(input) || input.ServerName !== SERVER_NAME || typeof input.ToolName !== "string") return false;
		if (ended) {
			this.#expected.delete(id);
			const pending = this.#pending.get(id);
			if (pending) {
				this.#dequeue(pending);
				pending.answer(failure("Antigravity closed the MCP request."));
			}
		} else {
			const args = input.Arguments ?? {};
			this.#expected.set(id, { name: input.ToolName, args });
			for (const request of this.#early) {
				if (request.name === input.ToolName && isDeepStrictEqual(request.args, args)) {
					this.#early.delete(request);
					request.wake(true);
					break;
				}
			}
		}
		return true;
	}

	#match(name: string, args: unknown): string | undefined {
		for (const [id, pending] of this.#expected) {
			if (pending.name === name && isDeepStrictEqual(pending.args, args)) return id;
		}
		return undefined;
	}

	// HTTP can overtake ACP stdout even when agy wrote the announcement first. Wait
	// for that exact call, never grant on timeout and never carry a waiter into another turn.
	async #awaitAnnouncement(name: string, args: unknown, signal: AbortSignal): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const cancel = () => resolve(false);
		const request = { name, args, wake: resolve };
		this.#early.add(request);
		const timer = setTimeout(cancel, 1_000);
		signal.addEventListener("abort", cancel, { once: true });
		try {
			return await promise;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
			this.#early.delete(request);
		}
	}

	async #call(params: unknown, signal: AbortSignal): Promise<Reply> {
		if (!this.#conversation || !isRecord(params) || !isRecord(params._meta) || params._meta["antigravity.google/conversation_id"] !== this.#conversation) {
			return failure("No matching active OMP conversation.");
		}
		const tool = this.#tools.find(t => `omp_${t.name}` === params.name);
		const args = params.arguments ?? {};
		if (!tool || !isRecord(args)) return failure("Unknown OMP tool or invalid arguments.");
		const name = `omp_${tool.name}`;
		let id = this.#match(name, args);
		if (!id && !signal.aborted && this.#early.size < 32 && await this.#awaitAnnouncement(name, args, signal)) {
			id = this.#match(name, args);
		}
		if (!id || signal.aborted) return failure("No matching pending ACP call.");
		this.#expected.delete(id);
		const { resolve, promise } = Promise.withResolvers<Reply>();
		const call: ToolCall = { type: "toolCall", name: tool.name, id: `omp_${randomUUID()}`, arguments: args };
		const pending = { call, answer: resolve };
		const abort = () => {
			this.#dequeue(pending);
			resolve(failure("MCP request cancelled."));
		};
		this.#pending.set(id, pending);
		this.#queue.push(pending);
		signal.addEventListener("abort", abort, { once: true });
		this.#wake?.();
		try {
			return await promise;
		} finally {
			signal.removeEventListener("abort", abort);
			if (this.#pending.get(id) === pending) this.#pending.delete(id);
		}
	}

	#dequeue(request: NativeRequest): void {
		const index = this.#queue.indexOf(request);
		if (index >= 0) this.#queue.splice(index, 1);
	}

	listen(conversation: string, wake: () => void): void {
		this.#conversation = conversation;
		this.#wake = wake;
		if (this.#queue.length) wake();
	}

	/** Serialize simultaneous calls through separate OMP turns; recheck the current grant. */
	take(tools: readonly Tool[], plan: boolean): NativeRequest | undefined {
		for (let next = this.#queue.shift(); next; next = this.#queue.shift()) {
			const name = next.call.name;
			if (tools.some(tool => tool.name === name) && (!plan || ["read", "grep", "glob", "wait", "todo"].includes(name))) return next;
			next.answer(failure("This tool is not available in the current OMP session or mode."));
		}
		return undefined;
	}

	pause(): void {
		this.#wake = undefined;
	}

	endTurn(): void {
		this.pause();
		this.#conversation = undefined;
		this.#expected.clear();
		for (const request of this.#early) request.wake(false);
		this.#early.clear();
		this.#queue.length = 0;
		for (const request of this.#pending.values()) request.answer(failure("The OMP turn ended."));
		this.#pending.clear();
	}

	close(): void {
		this.endTurn();
		void this.#server.stop(true);
	}
}
