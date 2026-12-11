/**
 * Newline-delimited JSON-RPC 2.0 peer (ACP stdio transport).
 *
 * - Incremental framing over raw bytes: partial reads and multi-byte UTF-8 split across chunks are
 *   reassembled before decoding; a frame larger than `maxFrameBytes` is a fatal protocol error, so
 *   memory stays bounded.
 * - Requests are correlated by id; concurrent requests, inbound requests and notifications are
 *   multiplexed. Late responses to abandoned (timed-out/aborted) requests are dropped and logged.
 * - Writes are serialized and awaited (stdin backpressure); a write failure closes the peer.
 * - Inbound notifications are dispatched synchronously in arrival order, before any promise
 *   continuation of a response that arrived after them.
 */

import { isRecord } from "../util/guards.ts";
import type { DiagnosticSink, TrafficRecord } from "../diagnostics/logger.ts";
import { AgyError, RpcError } from "./errors.ts";
import { type JsonRpcId, RpcErrorCode } from "./types.ts";

export interface ByteSink {
	write(chunk: Uint8Array): Promise<void>;
	close(): Promise<void>;
}

export class InboundRequestError extends Error {
	readonly code: number;
	readonly data: unknown;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

export interface PeerHandlers {
	onNotification(method: string, params: unknown): void;
	/** Resolve with the result, or throw {@link InboundRequestError}. `signal` aborts on `$/cancel_request`. */
	onRequest(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
	/** Non-fatal oddities: non-JSON stdout lines, unknown response ids. */
	onWarning(message: string): void;
}

export interface PeerOptions {
	/** Diagnostics label, e.g. the process key. */
	label: string;
	maxFrameBytes: number;
	diagnostics: DiagnosticSink;
}

export interface RequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

interface Pending {
	method: string;
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: Timer | undefined;
	cleanup(): void;
}

const NEWLINE = 0x0a;

export class JsonRpcPeer {
	readonly #input: ReadableStream<Uint8Array>;
	readonly #output: ByteSink;
	readonly #handlers: PeerHandlers;
	readonly #options: PeerOptions;
	readonly #pending = new Map<JsonRpcId, Pending>();
	/** Ids we stopped waiting for; their late answers are dropped quietly. */
	readonly #abandoned = new Map<JsonRpcId, string>();
	readonly #inbound = new Map<JsonRpcId, AbortController>();
	readonly #decoder = new TextDecoder("utf-8", { fatal: false });
	readonly #encoder = new TextEncoder();
	#nextId = 1;
	#writeChain: Promise<void> = Promise.resolve();
	#closedError: AgyError | undefined;
	readonly #closed = Promise.withResolvers<AgyError>();
	#lastInboundAt = 0;

	constructor(input: ReadableStream<Uint8Array>, output: ByteSink, handlers: PeerHandlers, options: PeerOptions) {
		this.#input = input;
		this.#output = output;
		this.#handlers = handlers;
		this.#options = options;
	}

	/** Resolves once with the reason the peer closed. */
	get closed(): Promise<AgyError> {
		return this.#closed.promise;
	}

	get isClosed(): boolean {
		return this.#closedError !== undefined;
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	/** Epoch ms of the last well-formed inbound message (0 = none yet). */
	get lastInboundAt(): number {
		return this.#lastInboundAt;
	}

	start(): void {
		void this.#readLoop();
	}

	request(method: string, params: unknown, options: RequestOptions = {}): Promise<unknown> {
		if (this.#closedError) return Promise.reject(this.#closedError);
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const signal = options.signal;
		const onAbort = () => {
			this.#abandon(id, new AgyError("cancelled", `${method} was cancelled`));
		};
		const pending: Pending = {
			method,
			resolve,
			reject,
			timer: undefined,
			cleanup: () => {
				clearTimeout(pending.timer);
				signal?.removeEventListener("abort", onAbort);
			},
		};
		if (options.timeoutMs && options.timeoutMs > 0) {
			const timeoutMs = options.timeoutMs;
			pending.timer = setTimeout(() => {
				this.#abandon(
					id,
					new AgyError("request-timeout", `${method} got no response within ${Math.round(timeoutMs / 1000)}s`),
				);
			}, timeoutMs);
		}
		if (signal) {
			if (signal.aborted) return Promise.reject(new AgyError("cancelled", `${method} was cancelled`));
			signal.addEventListener("abort", onAbort, { once: true });
		}
		this.#pending.set(id, pending);
		this.#send({ jsonrpc: "2.0", id, method, params }, { type: "request", method, id, payload: params }).catch(
			(error: unknown) => {
				this.#settle(id, undefined, error instanceof AgyError ? error : new AgyError("transport", String(error)));
			},
		);
		return promise;
	}

	notify(method: string, params: unknown): Promise<void> {
		if (this.#closedError) return Promise.reject(this.#closedError);
		return this.#send({ jsonrpc: "2.0", method, params }, { type: "notification", method, payload: params });
	}

	/** Close with `reason`; every pending request rejects with it. Idempotent. */
	close(reason: AgyError): void {
		if (this.#closedError) return;
		this.#closedError = reason;
		for (const [id, pending] of this.#pending) {
			pending.cleanup();
			pending.reject(reason);
			this.#pending.delete(id);
		}
		for (const controller of this.#inbound.values()) controller.abort(reason);
		this.#inbound.clear();
		this.#closed.resolve(reason);
		void this.#output.close().catch(() => {});
	}

	#abandon(id: JsonRpcId, error: AgyError): void {
		const pending = this.#pending.get(id);
		if (!pending) return;
		this.#abandoned.set(id, pending.method);
		// Bound the abandoned-id memory; very old ids will never be answered.
		if (this.#abandoned.size > 1024) {
			const oldest = this.#abandoned.keys().next().value;
			if (oldest !== undefined) this.#abandoned.delete(oldest);
		}
		this.#settle(id, undefined, error);
	}

	#settle(id: JsonRpcId, result: unknown, error: Error | undefined): void {
		const pending = this.#pending.get(id);
		if (!pending) return;
		this.#pending.delete(id);
		pending.cleanup();
		if (error) pending.reject(error);
		else pending.resolve(result);
	}

	#send(message: Record<string, unknown>, record: { type: string; method?: string; id?: JsonRpcId; payload?: unknown }): Promise<void> {
		const bytes = this.#encoder.encode(`${JSON.stringify(message)}\n`);
		if (this.#options.diagnostics.enabled) {
			this.#options.diagnostics.traffic(this.#options.label, { direction: "out", bytes: bytes.length, ...record });
		}
		const write = this.#writeChain.then(() => {
			if (this.#closedError) throw this.#closedError;
			return this.#output.write(bytes);
		});
		this.#writeChain = write.catch((error: unknown) => {
			if (!this.#closedError) {
				this.close(new AgyError("transport", `Writing to the runtime failed: ${error instanceof Error ? error.message : String(error)}`));
			}
		});
		return write;
	}

	async #readLoop(): Promise<void> {
		const reader = this.#input.getReader();
		let parts: Uint8Array[] = [];
		let partBytes = 0;
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				if (!value || value.length === 0) continue;
				let start = 0;
				while (start < value.length) {
					const newline = value.indexOf(NEWLINE, start);
					if (newline === -1) {
						const rest = value.subarray(start);
						partBytes += rest.length;
						if (partBytes > this.#options.maxFrameBytes) {
							throw new AgyError(
								"protocol",
								`Runtime sent a frame larger than ${this.#options.maxFrameBytes} bytes without a newline`,
							);
						}
						// Copy: the reader may reuse the chunk buffer.
						parts.push(rest.slice());
						break;
					}
					const tail = value.subarray(start, newline);
					const frameBytes = partBytes + tail.length;
					if (frameBytes > this.#options.maxFrameBytes) {
						throw new AgyError("protocol", `Runtime sent a frame of ${frameBytes} bytes (limit ${this.#options.maxFrameBytes})`);
					}
					let frame: Uint8Array;
					if (parts.length === 0) frame = tail;
					else {
						frame = new Uint8Array(frameBytes);
						let offset = 0;
						for (const part of parts) {
							frame.set(part, offset);
							offset += part.length;
						}
						frame.set(tail, offset);
						parts = [];
						partBytes = 0;
					}
					start = newline + 1;
					this.#handleFrame(frame);
					if (this.#closedError) return;
				}
			}
			this.close(new AgyError("runtime-terminated", "Runtime closed its output stream"));
		} catch (error) {
			this.close(error instanceof AgyError ? error : new AgyError("transport", `Reading from the runtime failed: ${String(error)}`));
		} finally {
			reader.releaseLock();
		}
	}

	#handleFrame(frame: Uint8Array): void {
		const text = this.#decoder.decode(frame).trim();
		if (text.length === 0) return;
		let message: unknown;
		try {
			message = JSON.parse(text);
		} catch {
			// agy can print plain lines (e.g. "Opening in existing browser session.") on stdout.
			this.#warn(`Ignored non-JSON stdout line (${text.length} chars)`, frame.length);
			return;
		}
		if (!isRecord(message) || message.jsonrpc !== "2.0") {
			this.#warn("Ignored a message that is not JSON-RPC 2.0", frame.length);
			return;
		}
		this.#lastInboundAt = Date.now();
		const id = message.id;
		const hasId = typeof id === "number" || typeof id === "string";
		const method = typeof message.method === "string" ? message.method : undefined;

		if (method !== undefined && hasId) {
			this.#trace({ direction: "in", type: "request", method, id, bytes: frame.length, payload: message.params });
			this.#handleInboundRequest(id, method, message.params);
			return;
		}
		if (method !== undefined) {
			this.#trace({ direction: "in", type: "notification", method, bytes: frame.length, payload: message.params });
			if (method === "$/cancel_request") {
				const target = isRecord(message.params) ? message.params.requestId : undefined;
				if (typeof target === "number" || typeof target === "string") this.#inbound.get(target)?.abort();
				return;
			}
			try {
				this.#handlers.onNotification(method, message.params);
			} catch (error) {
				this.#handlers.onWarning(`Notification handler for ${method} threw: ${String(error)}`);
			}
			return;
		}
		if (hasId && ("result" in message || "error" in message)) {
			const pending = this.#pending.get(id);
			const requestMethod = pending?.method ?? this.#abandoned.get(id);
			if ("error" in message) {
				const err = isRecord(message.error) ? message.error : {};
				const code = typeof err.code === "number" ? err.code : RpcErrorCode.InternalError;
				const errMessage = typeof err.message === "string" ? err.message : "Unknown error";
				this.#trace({ direction: "in", type: "error-response", method: requestMethod, id, bytes: frame.length, payload: message.error });
				if (!pending) return this.#lateResponse(id);
				this.#settle(id, undefined, new RpcError(pending.method, code, errMessage, err.data));
			} else {
				this.#trace({ direction: "in", type: "response", method: requestMethod, id, bytes: frame.length, payload: message.result });
				if (!pending) return this.#lateResponse(id);
				this.#settle(id, message.result, undefined);
			}
			return;
		}
		this.#warn("Ignored a JSON-RPC message with neither method nor result/error", frame.length);
	}

	#lateResponse(id: JsonRpcId): void {
		if (this.#abandoned.delete(id)) return;
		this.#handlers.onWarning(`Ignored a response to unknown request id ${String(id)}`);
	}

	#handleInboundRequest(id: JsonRpcId, method: string, params: unknown): void {
		const controller = new AbortController();
		this.#inbound.set(id, controller);
		this.#handlers
			.onRequest(method, params, controller.signal)
			.then(
				result => ({ jsonrpc: "2.0", id, result: result ?? null }),
				(error: unknown) => {
					const code = error instanceof InboundRequestError ? error.code : RpcErrorCode.InternalError;
					const message = error instanceof Error ? error.message : String(error);
					const data = error instanceof InboundRequestError ? error.data : undefined;
					return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
				},
			)
			.then(response => {
				this.#inbound.delete(id);
				if (this.#closedError) return;
				const type = "error" in response ? "error-response" : "response";
				const payload = "error" in response ? response.error : response.result;
				return this.#send(response, { type, method, id, payload });
			})
			.catch(() => {
				// #send already closed the peer on write failure.
			});
	}

	#trace(record: TrafficRecord): void {
		if (this.#options.diagnostics.enabled) this.#options.diagnostics.traffic(this.#options.label, record);
	}

	#warn(message: string, bytes: number): void {
		this.#trace({ direction: "in", type: "invalid", bytes, note: message });
		this.#handlers.onWarning(message);
	}
}
