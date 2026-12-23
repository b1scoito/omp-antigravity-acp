/**
 * An MCP call stops at OMP's normal tool boundary. The HTTP request waits for the next
 * provider call, which carries the validated, permission-checked tool's real result.
 * No tool implementation, session registry or arbitrary dispatch API is exposed here.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ContentBlock, McpServer } from "../acp/types.ts";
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

interface Pending {
	order: number;
	requests: NativeRequest[];
}

const MAX_BATCH = 8;
const BATCHABLE = ["read", "grep", "glob", "bash", "todo"];

function batchNames(tools: readonly Tool[]): string[] {
	return tools.filter(t => BATCHABLE.includes(t.name)).map(t => t.name);
}

function batchUsage(names: string[]): string {
	return `omp_batch: For 2–${MAX_BATCH} independent calls use one {calls:[{name,arguments},...]} in place of separate MCP requests. Use unprefixed names (${names.join(", ")}) and the same arguments as each individual tool. OMP returns results in order.`;
}

// OMP can move descriptions into its own system prompt. That prompt is not sent to
// agy, so the MCP catalog must stand on its own even when every description is blank.
const USAGE: Record<string, string> = {
	task: "Delegate to OMP Agent Hub workers instead of internal subagents. Use {context, tasks:[{name,task,solutionSpace}]} for a batch; omit agent for the default worker.",
	wait: "Wait for OMP jobs or workers and receive results, instead of sleeping or polling. No job IDs needed.",
	todo: "Update the existing phased checklist instead of update_steps. Use op=view, start/done with exact task text, or append with items. Only init a new list.",
	bash: "Run a shell command in OMP with {command}. Long commands and watchers stay visible as OMP jobs.",
	read: "Read a file or path:line-range with {path}. Also inspect proc:// jobs and agent:// workers.",
	write: "Write {path,content}. Message or revive an existing OMP worker via agent://Name.",
	edit: "Apply an OMP edit to an existing file using the advertised patch format.",
	grep: "Search file contents with {pattern,path}.",
	glob: "Find files with a glob in {path}.",
	eval: "Run Python or JS in OMP's persistent kernel with {language,code,title}. Use a short action title.",
};

function usage(tool: Tool): string {
	const required = isRecord(tool.parameters) ? tool.parameters.required : undefined;
	const intent = Array.isArray(required) && required.includes("i") ? " Include i (brief intent, 2–6 words)." : "";
	return `omp_${tool.name}: ${USAGE[tool.name]}${intent}`;
}

function guidance(tools: readonly Tool[]): string {
	const names = batchNames(tools);
	return [
		`This editor is OMP. For new work prefer its MCP server ${SERVER_NAME} over equivalent built-ins so the user can see and control the work in OMP.`,
		`Use call_mcp_tool with ServerName="${SERVER_NAME}", ToolName from this list and Arguments matching its schema.`,
		...tools.map(usage),
		...(names.length ? [batchUsage(names)] : []),
		"Keep existing jobs with their original runner. Antigravity task-* IDs are not OMP jobs. Never repeat a launch or retry a denied action with another tool.",
	].join("\n");
}

function allowed(name: string, tools: readonly Tool[], plan: boolean): boolean {
	return tools.some(tool => tool.name === name) && (!plan || ["read", "grep", "glob", "wait", "todo"].includes(name));
}

function failure(text: string): Reply {
	return { content: [{ type: "text", text }], isError: true };
}

export class NativeMcp {
	readonly descriptor: McpServer;
	readonly #server: Bun.Server<undefined>;
	readonly #tools: readonly Tool[];
	readonly #expected = new Map<string, { name: string; args: unknown; intent?: string; order: number }>();
	#order = 0;
	readonly #early = new Set<{ name: string; args: unknown; wake(matched: boolean): void }>();
	readonly #pending = new Map<string, Pending>();
	readonly #queue: Pending[] = [];
	#wake?: () => void;
	#conversation?: string;
	#requests = 0;

	get status(): string {
		return `OMP MCP: ${this.#requests} ${this.#requests === 1 ? "call" : "calls"} handed to OMP · ${this.#tools.map(tool => tool.name).join(", ")}`;
	}

	/** A separate ACP attachment, not part of the user's text or a system prompt override. */
	context(tools: readonly Tool[], plan: boolean): ContentBlock | undefined {
		const active = this.#tools.filter(tool => allowed(tool.name, tools, plan));
		if (!active.length) return undefined;
		return {
			type: "resource",
			resource: { uri: "omp://session/tools", mimeType: "text/plain", text: guidance(active) },
		};
	}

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
						return reply({
							protocolVersion: "2025-03-26", capabilities: { tools: {} },
							serverInfo: { name: SERVER_NAME, version: "1" }, instructions: guidance(this.#tools),
						});
					case "ping": return reply({});
					case "tools/list": {
						const catalog = this.#tools.map(tool => ({
							name: `omp_${tool.name}`, inputSchema: tool.parameters,
							description: tool.description ? `${usage(tool)}\n${tool.description}` : usage(tool),
						}));
						const names = batchNames(this.#tools);
						if (!names.length) return reply({ tools: catalog });
						const item = {
							type: "object", required: ["name", "arguments"], additionalProperties: false,
							properties: { name: { type: "string", enum: names }, arguments: { type: "object" } },
						};
						const inputSchema = {
							type: "object", required: ["calls"], additionalProperties: false,
							properties: { calls: { type: "array", minItems: 2, maxItems: MAX_BATCH, items: item } },
						};
						return reply({ tools: [...catalog, { name: "omp_batch", inputSchema, description: batchUsage(names) }] });
					}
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
				for (const request of pending.requests) request.answer(failure("Antigravity closed the MCP request."));
			}
		} else {
			const args = input.Arguments ?? {};
			const intent = typeof input.toolSummary === "string" ? input.toolSummary.trim() : undefined;
			this.#expected.set(id, { name: input.ToolName, args, intent, order: this.#order++ });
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
		const name = params.name;
		const args = params.arguments ?? {};
		if (typeof name !== "string" || !isRecord(args)) return failure("Invalid OMP request.");
		const batched = name === "omp_batch";
		const items = batched ? args.calls : [{ name: this.#tools.find(t => `omp_${t.name}` === name)?.name, arguments: args }];
		if (!Array.isArray(items) || (batched && (items.length < 2 || items.length > MAX_BATCH))) return failure("Invalid OMP batch size.");
		const calls: ToolCall[] = [];
		for (const item of items) {
			if (!isRecord(item) || !isRecord(item.arguments) || typeof item.name !== "string" ||
				(batched && !BATCHABLE.includes(item.name)) || !this.#tools.some(t => t.name === item.name)) {
				return failure("Unknown OMP tool or invalid arguments.");
			}
			calls.push({ type: "toolCall", name: item.name, id: `omp_${randomUUID()}`, arguments: item.arguments });
		}
		let id = this.#match(name, args);
		if (!id && !signal.aborted && this.#early.size < 32 && await this.#awaitAnnouncement(name, args, signal)) {
			id = this.#match(name, args);
		}
		if (!id || signal.aborted) return failure("No matching pending ACP call.");
		const announced = this.#expected.get(id)!;
		this.#expected.delete(id);
		const answers: Promise<Reply>[] = [];
		const requests = calls.map(call => {
			const label = call.name === "eval" ? call.arguments.title : call.arguments.i;
			const intent = (typeof label === "string" && label.trim()) || announced.intent;
			if (intent) call.intent = intent;
			const { resolve, promise } = Promise.withResolvers<Reply>();
			answers.push(promise);
			return { call, answer: resolve };
		});
		const pending = { requests, order: announced.order };
		const abort = () => {
			this.#dequeue(pending);
			for (const request of requests) request.answer(failure("MCP request cancelled."));
		};
		this.#pending.set(id, pending);
		this.#queue.push(pending);
		signal.addEventListener("abort", abort, { once: true });
		this.#wake?.();
		try {
			if (!batched) return await answers[0]!;
			const results = await Promise.all(answers);
			const content: Reply["content"] = [];
			for (const [index, result] of results.entries()) {
				content.push({ type: "text", text: `${index + 1}. ${calls[index]!.name}: ${result.isError ? "error" : "ok"}` }, ...result.content);
			}
			return { content, isError: results.every(result => result.isError) };
		} finally {
			signal.removeEventListener("abort", abort);
			if (this.#pending.get(id) === pending) this.#pending.delete(id);
		}
	}

	#dequeue(request: Pending): void {
		const index = this.#queue.indexOf(request);
		if (index >= 0) this.#queue.splice(index, 1);
	}

	listen(conversation: string, wake: () => void): void {
		this.#conversation = conversation;
		this.#wake = wake;
		if (this.#queue.length) wake();
	}

	/** HTTP arrivals can be reordered. Give OMP one batch in ACP order and recheck every grant. */
	take(tools: readonly Tool[], plan: boolean): NativeRequest[] {
		const batch: NativeRequest[] = [];
		if (this.#queue.length > 1) this.#queue.sort((a, b) => a.order - b.order);
		for (const { requests } of this.#queue) {
			if (requests.every(request => allowed(request.call.name, tools, plan))) batch.push(...requests);
			else for (const request of requests) request.answer(failure("This tool is not available in the current OMP session or mode."));
		}
		this.#queue.length = 0;
		this.#requests += batch.length;
		return batch;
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
		for (const { requests } of this.#pending.values()) {
			for (const request of requests) request.answer(failure("The OMP turn ended."));
		}
		this.#pending.clear();
	}

	close(): void {
		this.endTurn();
		void this.#server.stop(true);
	}
}
