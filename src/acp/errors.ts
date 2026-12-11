/**
 * Error taxonomy. Every failure the extension reports maps to exactly one `kind`, so a quiet
 * stream, a dead process, an explicit upstream 429 and a local transport fault never look alike.
 */

export type AgyErrorKind =
	/** The executable could not be resolved or started. */
	| "runtime-unavailable"
	/** The runtime process exited or its pipes closed. */
	| "runtime-terminated"
	/** Malformed or unexpected protocol traffic, version mismatch. */
	| "protocol"
	/** The agent answered a request with a JSON-RPC error. */
	| "rpc"
	/** ACP `auth_required` (-32000) or an equivalent message. */
	| "auth-required"
	/** Upstream reported RESOURCE_EXHAUSTED / 429 / quota exhaustion explicitly. */
	| "rate-limited"
	/** A setup request (initialize, session/new, set_config_option ...) got no answer in time. */
	| "request-timeout"
	/** A prompt produced no event at all within the first-event window. */
	| "first-event-timeout"
	/** A prompt went quiet for longer than the inactivity window while the process stayed alive. */
	| "inactivity-timeout"
	/** A prompt exceeded the configured overall duration. */
	| "turn-timeout"
	/** The requested model or reasoning level is not offered, or the runtime did not confirm it. */
	| "model-selection"
	/** The turn's prompt was already delivered once; it is never replayed automatically. */
	| "replay-refused"
	/** Another turn is still running on the same session. */
	| "busy"
	/** The user cancelled. */
	| "cancelled"
	/** Writing to the runtime failed. */
	| "transport";

export interface AgyErrorRecord {
	kind: AgyErrorKind;
	message: string;
	at: string;
	code?: number;
	detail?: string;
}

export class AgyError extends Error {
	readonly kind: AgyErrorKind;
	readonly code: number | undefined;
	readonly detail: string | undefined;

	constructor(kind: AgyErrorKind, message: string, options?: { code?: number; detail?: string; cause?: unknown }) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		this.name = "AgyError";
		this.kind = kind;
		this.code = options?.code;
		this.detail = options?.detail;
	}

	toRecord(): AgyErrorRecord {
		return {
			kind: this.kind,
			message: this.message,
			at: new Date().toISOString(),
			...(this.code === undefined ? {} : { code: this.code }),
			...(this.detail === undefined ? {} : { detail: this.detail }),
		};
	}
}

/** JSON-RPC error answered by the agent, kept verbatim. */
export class RpcError extends AgyError {
	readonly data: unknown;
	readonly method: string;

	constructor(method: string, code: number, message: string, data?: unknown) {
		super(classifyRpcKind(code, message), message, { code, detail: `${method} → ${code}` });
		this.name = "RpcError";
		this.method = method;
		this.data = data;
	}
}

/**
 * Upstream quota wording agy uses: RPC errors, and the final `⚠ …` notice it prints after its own
 * silent retries ("⚠ API error (attempt 7): RESOURCE_EXHAUSTED (code 429): …",
 * "⚠ Individual quota reached. … Resets in 124h22m23s.").
 */
export const RATE_LIMIT_PATTERN = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b429 Too Many Requests\b|\b[Qq]uota (?:reached|exceeded|exhausted)\b/;

const AUTH_PATTERN = /\bauthentication required\b|\bnot logged in\b|\bunauthenticated\b|\bauth_required\b/i;

function classifyRpcKind(code: number, message: string): AgyErrorKind {
	if (code === -32000 || AUTH_PATTERN.test(message)) return "auth-required";
	if (RATE_LIMIT_PATTERN.test(message)) return "rate-limited";
	return "rpc";
}

export function asAgyError(error: unknown, fallback: AgyErrorKind = "transport"): AgyError {
	if (error instanceof AgyError) return error;
	if (error instanceof Error) return new AgyError(fallback, error.message, { cause: error });
	return new AgyError(fallback, String(error));
}
