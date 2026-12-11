/**
 * OMP command-backed provider (docs/extensions.md "Command-backed providers"): selecting an `agy/…`
 * model makes the main OMP session's turns run on Antigravity. Antigravity owns inference, context,
 * tools and its agent loop; each OMP turn is one Antigravity prompt turn (plus one per question it
 * asks). Antigravity's tool calls appear as OMP tool calls marked as already executed, so OMP's loop
 * runs none of them and ends the turn (no nested loop).
 */

import type { Api, AssistantMessageEventStream, Context, Model, OAuthLoginCallbacks, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { ExtensionContext, ProviderConfig, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { AgyError, asAgyError } from "../acp/errors.ts";
import type { AgyConfig } from "../config/schema.ts";
import type { Roster } from "../models/roster.ts";
import type { RosterStore } from "../models/store.ts";
import type { AgyPayload, SessionManager } from "../sessions/manager.ts";
import { answerPrompt, askUser } from "./ask.ts";
import { buildHandoff, extractInput, historyBefore, unseenMessages } from "./input.ts";
import { liveToolSettler } from "./live-settle.ts";
import { askResult } from "./tools.ts";
import { createPermissionAsker } from "./permissions.ts";
import { MessageWriter } from "./writer.ts";

import { API_ID } from "./ids.ts";
import { LOGIN_MARKER } from "./login.ts";
/** `.invalid` never resolves; nothing is ever sent to it. */
const BASE_URL = "https://agy.invalid/";

const OMP_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 65_536;

type ThinkingConfig = NonNullable<ProviderModelConfig["thinking"]>;

/** OMP model list from the roster: offered, not rejected. Reasoning efforts are the runtime's levels that OMP can name. */
export function providerModels(roster: Roster | undefined, imagesSupported: boolean): ProviderModelConfig[] {
	if (!roster || roster.source !== "config-options") return [];
	const fallbackWindow = roster.models.find(m => m.contextWindow)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	return roster.models
		.filter(model => model.offered && model.selectable !== "rejected")
		.map(model => {
			const efforts = (model.levels ?? []).map(l => l.value).filter(v => OMP_EFFORTS.includes(v));
			const config: ProviderModelConfig = {
				id: model.id,
				name: `${model.name}${model.selectable === "unprobed" ? " (unverified)" : ""}`,
				reasoning: efforts.length > 0,
				input: imagesSupported ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: model.contextWindow ?? fallbackWindow,
				maxTokens: DEFAULT_MAX_TOKENS,
			};
			if (efforts.length > 0) {
				// Effort is a const enum in pi-catalog; these strings are exactly its values (filtered above).
				config.thinking = { mode: "effort", efforts: efforts as unknown as ThinkingConfig["efforts"] };
			}
			return config;
		});
}

/** Questions answered in one reply before the rest are left in Antigravity's text. */
const MAX_QUESTION_ROUNDS = 8;

export interface ProviderDeps {
	manager: SessionManager;
	roster: RosterStore;
	loadConfig(cwd: string): AgyConfig;
	/** UI context of the OMP session that owns `sessionId`. */
	contextFor(sessionId: string | undefined): ExtensionContext | undefined;
	createStream(): AssistantMessageEventStream;
	imagesSupported(): boolean;
	/** OMP's provider-executed tool-call marker, when the host exposes it. */
	executedMarker: symbol | undefined;
	/** `/login`: the official `agy login`; resolves to the marker OMP stores. */
	login(callbacks: OAuthLoginCallbacks): Promise<string>;
}

export function createStreamSimple(deps: ProviderDeps): NonNullable<ProviderConfig["streamSimple"]> {
	return (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
		const stream = deps.createStream();
		const sessionId = options?.sessionId;
		const ctx = deps.contextFor(sessionId);
		const cwd = options?.cwd ?? ctx?.cwd ?? process.cwd();
		let config: AgyConfig | undefined;
		let configError: unknown;
		try {
			config = deps.loadConfig(cwd);
		} catch (error) {
			configError = error;
		}
		const writer = new MessageWriter(model, stream, {
			toolRendering: config?.toolRendering ?? "native",
			executedMarker: deps.executedMarker,
			onToolResult: options?.cursorOnToolResult,
			onToolSettled: liveToolSettler(options),
			onStatus: text => ctx?.ui.setWorkingMessage(text),
		});
		void (async () => {
			let payload: AgyPayload | undefined;
			try {
				if (!config) throw asAgyError(configError, "protocol");
				if (!sessionId || sessionId.includes(":")) {
					// Side requests (handoffs, summaries) would inject OMP harness prompts into the Antigravity conversation.
					throw new AgyError(
						"protocol",
						"Antigravity runs as an agent with its own conversation; OMP side requests without the main session id (summaries, handoffs) are not supported for agy models.",
					);
				}
				const input = extractInput(context, deps.imagesSupported());
				// Before prepare: a re-run of an input that already ran tools must not open or restore anything.
				deps.manager.assertNotDelivered(sessionId, input.key);
				const { session } = await deps.manager.prepare(sessionId, cwd, input.payload, config);
				// Hand over what this Antigravity conversation has not seen: the branch from before it
				// started (once), and what other models said since its last turn.
				const messages = context.messages;
				const priorHistory = !session.historyComplete;
				const history =
					session.turns === 0
						? messages.slice(0, input.start)
						: [
								...(priorHistory ? historyBefore(messages, input.start, session.agySessionId) : []),
								...unseenMessages(messages, input.since, input.start),
							];
				const built = buildHandoff(history);
				const handoff = built && built.type === "text" && built.text !== session.lastHandoff ? built : undefined;
				const prompt = handoff ? [handoff, ...input.blocks] : input.blocks;
				const level = options?.reasoning === undefined || !model.reasoning ? undefined : String(options.reasoning);
				await deps.manager.select(session, { modelId: model.id, ...(level ? { level } : {}) });
				const asker = createPermissionAsker(() => deps.contextFor(sessionId), cwd);
				// Recorded in this turn's payload, so a restored conversation does not get it again.
				session.historyComplete = true;
				let result;
				try {
					result = await deps.manager.runTurn(session, prompt, input.key, writer, asker, options?.signal, config);
				} catch (error) {
					session.historyComplete = !priorHistory;
					throw error;
				}
				if (handoff?.type === "text") session.lastHandoff = handoff.text;
				payload = result.payload;
				writer.addUsage(result.usage, session.usage);
				// Antigravity's questions are asked with OMP's dialog; the answer continues the reply.
				for (let round = 1; result.outcome === "completed" && round <= MAX_QUESTION_ROUNDS; round++) {
					const [open] = writer.openQuestions;
					if (!open) break;
					const answers = await askUser(deps.contextFor(sessionId), open.questions, options?.signal);
					if (!answers) break;
					writer.answerQuestions(id => askResult(id, id === open.id ? answers : undefined));
					result = await deps.manager.runTurn(session, [{ type: "text", text: answerPrompt(answers) }], `${input.key}:answer-${round}`, writer, asker, options?.signal, config);
					payload = result.payload;
					writer.addUsage(result.usage, session.usage);
				}
				if (result.outcome === "completed") {
					// Always a normal stop (also at agy's max_tokens): OMP's "length" recovery would drop the
					// reply and re-send the input, and Antigravity already continues from where it stopped.
					writer.finish(payload);
				} else {
					const error = result.error ?? new AgyError("protocol", `Antigravity turn ended: ${result.stopReason ?? result.outcome}`);
					writer.fail(error, payload, result.outcome === "cancelled");
				}
			} catch (error) {
				const agyError = asAgyError(error, "protocol");
				writer.fail(agyError, payload, agyError.kind === "cancelled" || options?.signal?.aborted === true);
			} finally {
				ctx?.ui.setWorkingMessage(undefined);
			}
		})();
		return stream;
	};
}

export function providerConfig(deps: ProviderDeps, models: ProviderModelConfig[]): ProviderConfig {
	return {
		baseUrl: BASE_URL,
		// Not a credential: the runtime authenticates with agy's own login. Without a `/login` marker
		// OMP falls back to this one, so models stay usable when agy was signed in elsewhere.
		apiKey: LOGIN_MARKER,
		api: API_ID,
		streamSimple: createStreamSimple(deps),
		models,
		oauth: { name: "Antigravity (agy CLI)", login: deps.login },
	};
}
