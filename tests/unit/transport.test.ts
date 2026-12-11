import { describe, expect, test } from "bun:test";
import { AgyError, RpcError } from "../../src/acp/errors.ts";
import { InboundRequestError, JsonRpcPeer, type PeerHandlers } from "../../src/acp/transport.ts";
import { NULL_SINK } from "../../src/diagnostics/logger.ts";

interface Wire {
	peer: JsonRpcPeer;
	/** Feed raw bytes as the agent's stdout. */
	feed(bytes: Uint8Array | string): void;
	end(): void;
	/** Messages the peer wrote. */
	sent: Array<Record<string, unknown>>;
	notifications: Array<[string, unknown]>;
	warnings: string[];
	nextSent(): Promise<Record<string, unknown>>;
}

function wire(options: { maxFrameBytes?: number; onRequest?: PeerHandlers["onRequest"]; failWrites?: boolean } = {}): Wire {
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const input = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
	});
	const sent: Array<Record<string, unknown>> = [];
	const waiters: Array<(m: Record<string, unknown>) => void> = [];
	const decoder = new TextDecoder();
	const notifications: Array<[string, unknown]> = [];
	const warnings: string[] = [];
	const peer = new JsonRpcPeer(
		input,
		{
			async write(chunk) {
				if (options.failWrites) throw new Error("EPIPE");
				for (const line of decoder.decode(chunk).split("\n").filter(Boolean)) {
					const message = JSON.parse(line) as Record<string, unknown>;
					const waiter = waiters.shift();
					if (waiter) waiter(message);
					else sent.push(message);
				}
			},
			async close() {},
		},
		{
			onNotification: (method, params) => notifications.push([method, params]),
			onRequest: options.onRequest ?? (async () => ({})),
			onWarning: message => warnings.push(message),
		},
		{ label: "test", maxFrameBytes: options.maxFrameBytes ?? 1024 * 1024, diagnostics: NULL_SINK },
	);
	peer.start();
	return {
		peer,
		feed: bytes => controller.enqueue(typeof bytes === "string" ? encoder.encode(bytes) : bytes),
		end: () => controller.close(),
		sent,
		notifications,
		warnings,
		nextSent: () => {
			const queued = sent.shift();
			if (queued) return Promise.resolve(queued);
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			waiters.push(resolve);
			return promise;
		},
	};
}

const line = (message: unknown) => `${JSON.stringify(message)}\n`;

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof AgyError) return error as RpcError;
		throw error;
	}
	throw new Error("expected a rejection");
}

/** Frames are processed in order: once a later request's answer arrives, every earlier frame was handled. */
async function barrier(w: Wire): Promise<void> {
	const pending = w.peer.request("barrier", {});
	const request = await w.nextSent();
	w.feed(line({ jsonrpc: "2.0", id: request.id, result: null }));
	await pending;
}

describe("JsonRpcPeer", () => {
	test("reassembles frames split at every byte, including multi-byte UTF-8", async () => {
		const w = wire();
		const pending = w.peer.request("echo", {});
		const request = await w.nextSent();
		const bytes = new TextEncoder().encode(line({ jsonrpc: "2.0", id: request.id, result: { text: "naïve 🚀 ok" } }));
		for (const byte of bytes) w.feed(new Uint8Array([byte]));
		expect(await pending).toEqual({ text: "naïve 🚀 ok" });
	});

	test("handles several frames in one chunk and correlates out-of-order responses", async () => {
		const w = wire();
		const a = w.peer.request("a", {});
		const b = w.peer.request("b", {});
		const ra = await w.nextSent();
		const rb = await w.nextSent();
		w.feed(line({ jsonrpc: "2.0", id: rb.id, result: "B" }) + line({ jsonrpc: "2.0", method: "note", params: 1 }) + line({ jsonrpc: "2.0", id: ra.id, result: "A" }));
		expect(await Promise.all([a, b])).toEqual(["A", "B"]);
		expect(w.notifications).toEqual([["note", 1]]);
	});

	test("ignores non-JSON stdout lines and non-JSON-RPC objects with a warning", async () => {
		const w = wire();
		w.feed("Opening in existing browser session.\n");
		w.feed(line({ hello: "world" }));
		const pending = w.peer.request("x", {});
		const request = await w.nextSent();
		w.feed(line({ jsonrpc: "2.0", id: request.id, result: 1 }));
		expect(await pending).toBe(1);
		expect(w.warnings.length).toBe(2);
		expect(w.peer.isClosed).toBe(false);
	});

	test("maps JSON-RPC errors to RpcError with the agent's code and message", async () => {
		const w = wire();
		const pending = w.peer.request("session/set_config_option", {});
		const request = await w.nextSent();
		w.feed(line({ jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Unknown model ID: gemini-4-neon" } }));
		const error = await rejection(pending);
		expect(error).toBeInstanceOf(RpcError);
		expect(error.code).toBe(-32602);
		expect(error.message).toBe("Unknown model ID: gemini-4-neon");
		expect(error.kind).toBe("rpc");
	});

	test("classifies RESOURCE_EXHAUSTED and auth_required RPC errors", async () => {
		const w = wire();
		const p1 = w.peer.request("session/prompt", {});
		const r1 = await w.nextSent();
		w.feed(line({ jsonrpc: "2.0", id: r1.id, error: { code: -32603, message: "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted" } }));
		expect((await rejection(p1)).kind).toBe("rate-limited");
		const p2 = w.peer.request("session/new", {});
		const r2 = await w.nextSent();
		w.feed(line({ jsonrpc: "2.0", id: r2.id, error: { code: -32000, message: "Authentication required" } }));
		expect((await rejection(p2)).kind).toBe("auth-required");
	});

	test("an oversized frame closes the peer with a protocol error and rejects pending requests", async () => {
		const w = wire({ maxFrameBytes: 64 * 1024 });
		const pending = w.peer.request("x", {});
		await w.nextSent();
		w.feed("x".repeat(70 * 1024));
		const error = await rejection(pending);
		expect(error).toBeInstanceOf(AgyError);
		expect(error.kind).toBe("protocol");
		expect((await w.peer.closed).kind).toBe("protocol");
	});

	test("request timeout rejects and the late response is dropped silently", async () => {
		const w = wire();
		const pending = w.peer.request("slow", {}, { timeoutMs: 20 });
		const request = await w.nextSent();
		expect((await rejection(pending)).kind).toBe("request-timeout");
		w.feed(line({ jsonrpc: "2.0", id: request.id, result: "late" }));
		w.feed(line({ jsonrpc: "2.0", id: 999, result: "unknown" }));
		await barrier(w);
		expect(w.warnings).toEqual(["Ignored a response to unknown request id 999"]);
	});

	test("abort signal stops waiting for a request", async () => {
		const w = wire();
		const controller = new AbortController();
		const pending = w.peer.request("x", {}, { signal: controller.signal });
		await w.nextSent();
		controller.abort();
		expect((await rejection(pending)).kind).toBe("cancelled");
	});

	test("answers inbound requests, reports handler errors, and aborts on $/cancel_request", async () => {
		const seen: AbortSignal[] = [];
		const w = wire({
			onRequest: async (method, _params, signal) => {
				if (method === "boom") throw new InboundRequestError(-32601, "nope");
				if (method === "wait") {
					seen.push(signal);
					await new Promise(resolve => signal.addEventListener("abort", resolve));
					return { outcome: { outcome: "cancelled" } };
				}
				return { ok: true };
			},
		});
		w.feed(line({ jsonrpc: "2.0", id: "1", method: "fine", params: {} }));
		expect(await w.nextSent()).toEqual({ jsonrpc: "2.0", id: "1", result: { ok: true } });
		w.feed(line({ jsonrpc: "2.0", id: 2, method: "boom", params: {} }));
		expect(await w.nextSent()).toEqual({ jsonrpc: "2.0", id: 2, error: { code: -32601, message: "nope" } });
		w.feed(line({ jsonrpc: "2.0", id: 3, method: "wait", params: {} }));
		w.feed(line({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 3 } }));
		expect(await w.nextSent()).toEqual({ jsonrpc: "2.0", id: 3, result: { outcome: { outcome: "cancelled" } } });
		expect(seen[0]?.aborted).toBe(true);
	});

	test("end of stream closes the peer as runtime-terminated", async () => {
		const w = wire();
		const pending = w.peer.request("x", {});
		await w.nextSent();
		w.end();
		expect((await rejection(pending)).kind).toBe("runtime-terminated");
	});

	test("a write failure closes the peer as a transport error", async () => {
		const w = wire({ failWrites: true });
		const error = await rejection(w.peer.request("x", {}));
		expect(error).toBeInstanceOf(AgyError);
		expect((await w.peer.closed).kind).toBe("transport");
	});
});
