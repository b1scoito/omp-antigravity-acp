/**
 * OMP command-backed provider (docs/extensions.md "Command-backed providers"): selecting an `agy/…`
 * model makes an OMP session's turns run on Antigravity. Antigravity owns inference, context,
 * tools and its agent loop; each OMP turn is one Antigravity prompt turn (plus one per question it
 * asks). Antigravity's own calls are always marked already executed. An opt-in MCP request for an
 * OMP tool instead suspends the ACP reply until OMP's normal tool loop supplies its result.
 */

import type { Api, AssistantMessageEventStream, Context, Model, OAuthLoginCallbacks, SimpleStreamOptions, ToolResultMessage, UsageProvider } from "@oh-my-pi/pi-ai";
import type { ExtensionContext, ProviderConfig, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { AgyError, asAgyError } from "../acp/errors.ts";
import type { AgyConfig } from "../config/schema.ts";
import { type Roster, rosterModel } from "../models/roster.ts";
import { resolveAgyBinary } from "../runtime/binary.ts";
import { runPrediction } from "../runtime/prediction.ts";
import type { RosterStore } from "../models/store.ts";
import type { ContentBlock } from "../acp/types.ts";
import { TurnBuffer } from "../sessions/buffer.ts";
import type { NativeRequest } from "../sessions/native-mcp.ts";
import type { AgyPayload, LiveSession, SessionManager, TurnOutcome, TurnRun } from "../sessions/manager.ts";
import { answerPrompt, askUser } from "./ask.ts";
import { BackgroundWait } from "./background.ts";
import { buildHandoff, composerPrompt, extractInput, historyBefore, type InterruptedTurn, isJobNotice, unseenMessages, userBlocks } from "./input.ts";
import { type CommandFrame, liveBridge } from "./live-settle.ts";
import { todoHandoff, todoState } from "./todos.ts";
import { askResult } from "./tools.ts";
import { createPermissionAsker } from "./permissions.ts";
import { MessageWriter } from "./writer.ts";
import { isRecord } from "../util/guards.ts";

import { API_ID } from "./ids.ts";
import { LOGIN_MARKER } from "./login.ts";
/** `.invalid` never resolves; nothing is ever sent to it. */
const BASE_URL = "https://agy.invalid/";

const OMP_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 65_536;

type ThinkingConfig = NonNullable<ProviderModelConfig["thinking"]>;

type ModelCost = ProviderModelConfig["cost"];
const UNPRICED: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * OMP model list from the roster: offered, not rejected. Reasoning efforts are the runtime's levels that OMP can name.
 * `listPrice`: the model's pay-as-you-go price, which OMP shows plan usage at (unknown models stay unpriced).
 */
export function providerModels(roster: Roster | undefined, imagesSupported: boolean, listPrice: (id: string) => ModelCost | undefined = () => undefined): ProviderModelConfig[] {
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
				cost: listPrice(model.id) ?? UNPRICED,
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
/** Result of a call still running when its reply ends while the Antigravity turn goes on. */
const CONTINUES = "Still running; Antigravity continues with it in the next reply.";
/** How often a streaming reply checks whether Antigravity only waits on its background work (at most). */
const WAIT_POLL_MS = 1_000;
/** How soon a message typed before the reply shows anything is looked for in OMP's queue. */
const QUEUE_POLL_MS = 25;
const QUEUE_SETTLE_MS = 250;

export interface ProviderDeps {
	manager: SessionManager;
	roster: RosterStore;
	loadConfig(cwd: string): AgyConfig;
	/** UI context of the OMP session that owns `sessionId`. */
	contextFor(sessionId: string | undefined): ExtensionContext | undefined;
	/** The context of the session a reply is requested for (its id may be new; see `bindRequest`). */
	bindRequest(sessionId: string, child: boolean): ExtensionContext | undefined;
	recordInterruption(sessionId: string, checkpoint: InterruptedTurn): void;
	createStream(): AssistantMessageEventStream;
	imagesSupported(): boolean;
	/** OMP's provider-executed tool-call marker, when the host exposes it. */
	executedMarker: symbol | undefined;
	/** `/login`: the official `agy login`; resolves to the marker OMP stores. */
	login(callbacks: OAuthLoginCallbacks): Promise<string>;
	/** Account quotas for OMP's usage views (`agy usage`). */
	usage?: UsageProvider;
}

/** A running Antigravity turn between two OMP replies, and what it produced meanwhile. */
export interface Detached {
	session: LiveSession;
	run: TurnRun;
	buffer: TurnBuffer;
	/** Antigravity's running work as OMP background jobs (they wake the next reply). */
	wait: BackgroundWait | undefined;
	/** Steering already sent into the turn: its OMP message arrives as the next input. */
	steered: Set<string>;
	native?: NativeRequest[];
}

/**
 * Send what the user just typed into the Antigravity turn streaming in `sessionId`, ending the reply
 * there. OMP still queues the message itself; the reply it then requests continues the turn (the
 * message is not sent again). False when no reply can take it now (it is delivered as usual).
 */
export function steerReply(manager: SessionManager, sessionId: string, blocks: ContentBlock[]): boolean {
	return manager.steerable.get(sessionId)?.(blocks) ?? false;
}

/** An abort, model switch or tool hook can end the OMP run without a provider continuation. */
export function cancelPendingTool(manager: SessionManager, id: string): void {
	const pending = manager.detached.get(id);
	if (!pending?.native) return;
	manager.detached.delete(id);
	void pending.run.turn.cancel(new AgyError("cancelled", "OMP stopped while handling an MCP request."));
}

/** Steering is recognised by its text when OMP delivers it (OMP trims and envelopes typed text). */
function steeringKey(block: ContentBlock): string | undefined {
	return block.type === "text" ? block.text.trim() : undefined;
}

/**
 * OMP stores Task's shared context separately from the user message. Only general-purpose
 * workers can delegate to another agent runtime: agy cannot enforce a specialist's system
 * prompt, a narrowed tool grant, or a contract requiring OMP's yield tool.
 */
function workerContext(ctx: ExtensionContext): string | undefined {
	const init = ctx.sessionManager.getBranch().findLast(entry => entry.type === "session_init");
	if (!init) throw new AgyError("model-selection", "Cannot verify this OMP worker's task permissions. Use a native OMP model.");
	if (init.outputSchema !== undefined || init.workPoolYieldItems?.length) {
		throw new AgyError("model-selection", "Antigravity cannot yield structured results to OMP. Use a plain-text task or a native OMP model.");
	}
	if (
		!init.agent || !/^(?:task|m\d+)$/.test(init.agent) || init.readOnly || init.restrictToolNames ||
		init.mcpServers !== undefined || !["read", "bash", "edit", "write"].every(name => init.tools.includes(name))
	) {
		throw new AgyError("model-selection", "Antigravity runs its own tools. Use an unrestricted OMP task or a tagged model, not a restricted or specialist worker.");
	}
	return init.context;
}

/** Resolves once OMP has queued the message its `input` hook just announced (it does so right after the hook). */
async function messageQueued(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	// Something else is queued already: the new message cannot be told apart, so give it time to join.
	if (ctx.hasPendingMessages()) return Bun.sleep(QUEUE_SETTLE_MS);
	while (!signal.aborted && !ctx.hasPendingMessages()) await Bun.sleep(QUEUE_POLL_MS);
}

/**
 * One OMP reply. A reply normally carries one Antigravity turn; the turn continues in the next reply
 * when the user steers it (OMP's live steering: the steering message is recorded between the two) or
 * when Antigravity only waits on its background work (the reply ends like an OMP agent's that started
 * background jobs; the jobs wake the next one).
 */
export function createStreamSimple(deps: ProviderDeps): NonNullable<ProviderConfig["streamSimple"]> {
	const { detached, steerable } = deps.manager;
	return (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
		const stream = deps.createStream();
		const sessionId = options?.sessionId;
		const side = !sessionId || sessionId.includes(":");
		const ctx = side ? undefined : deps.bindRequest(sessionId, options?.parentSessionId !== undefined);
		const cwd = options?.cwd ?? ctx?.cwd ?? (options?.parentSessionId ? deps.contextFor(options.parentSessionId)?.cwd : undefined) ?? process.cwd();
		let config: AgyConfig | undefined;
		let configError: unknown;
		try {
			config = deps.loadConfig(cwd);
		} catch (error) {
			configError = error;
		}
		const worker = ctx?.agent?.kind === "sub";
		const tools = ctx?.agent?.kind === "main" && config?.ompTools.length && !config.sandbox && !config.agyArgs.some(arg => /^--sandbox(?:=|$)/.test(arg))
			? context.tools?.filter(tool => config.ompTools.includes(tool.name)) ?? [] : [];
		const cards = side ? undefined : liveBridge(options, () => branchOf(ctx));
		let frames: CommandFrame | undefined;
		const writer = new MessageWriter(model, stream, {
			toolRendering: config?.toolRendering ?? "native",
			executedMarker: deps.executedMarker,
			onToolResult: options?.cursorOnToolResult,
			live: cards,
			onStatus: text => ctx?.ui.setWorkingMessage(text),
		});

		/**
		 * Await the turn's end, or end this reply where the turn moves on to the next one (undefined).
		 * A reply only ends early once it shows something, or once OMP has a message queued to go on
		 * with: OMP fails and retries an empty reply that nothing follows.
		 */
		const drive = async (session: LiveSession, run: TurnRun, held: BackgroundWait | undefined, agyConfig: AgyConfig): Promise<TurnOutcome | undefined> => {
			const stop = new AbortController();
			const split = Promise.withResolvers<{ steer?: ContentBlock[]; native?: NativeRequest[] }>();
			const bridge = session.native;
			let batchTimer: Timer | undefined;
			bridge?.listen(session.agySessionId, () => {
				if (batchTimer) return;
				// Parallel calls arrive on separate HTTP connections. Collect the burst
				// without waiting on a sibling that might need its own approval first.
				batchTimer = setTimeout(() => {
					batchTimer = undefined;
					if (session.turn !== run.turn || run.turn.phase === "cancelling") return;
					const native = bridge.take(tools, session.state.mode === "plan");
					if (native.length) {
						bridge.pause();
						split.resolve({ native });
					}
				}, 10);
			});
			const live = () => session.turn === run.turn && (run.turn.phase === "generating" || run.turn.phase === "tool-running");
			const deliver = (blocks: ContentBlock[]): boolean => {
				if (!live() || writer.openQuestions.length > 0) return false;
				try {
					run.turn.steer(blocks);
				} catch {
					return false;
				}
				bridge?.pause();
				split.resolve({ steer: blocks });
				return true;
			};
			/**
			 * Typed before the reply shows anything. Antigravity can wait on its work for as long as that
			 * runs, so this goes in once OMP has the message queued, not only at the next output.
			 */
			let early: ContentBlock[] = [];
			const steerNow = (blocks: ContentBlock[]): boolean => {
				if (!live() || writer.openQuestions.length > 0) return false;
				if (writer.hasOutput) return deliver(blocks);
				if (early.length === 0) {
					void Promise.race([writer.shown, ...(ctx ? [messageQueued(ctx, stop.signal)] : [])]).then(() => {
						// Not sent when the reply ended first: OMP's own copy of the message is the next input.
						if (early.length > 0 && !stop.signal.aborted) deliver(early);
						early = [];
					});
				}
				early = [...early, ...blocks];
				return true;
			};
			steerable.set(session.ompSessionId, steerNow);
			// Esc snapshots a masked partial without waiting for session/cancel. Pin the
			// conversation on this branch before OMP starts the next request.
			const interrupted = () => {
				if (session.turn !== run.turn || run.turn.phase === "finished") return;
				const checkpoint = deps.manager.interruptedPayload(session);
				deps.recordInterruption(session.ompSessionId, {
					timestamp: writer.output.timestamp,
					inputTimestamp: context.messages.at(-1)?.timestamp,
					payload: checkpoint,
				});
				// OMP persists the partial immediately. Pair open calls before it
				// drains provider results, not when agy acknowledges cancellation.
				writer.fail(new AgyError("cancelled", "Cancelled by the user"), checkpoint, true);
			};
			options?.signal?.addEventListener("abort", interrupted, { once: true });
			// An MCP client needs a listening provider throughout the turn, including idle waits.
			const after = bridge ? 0 : agyConfig.timeouts.backgroundAfterMs;
			const timer =
				after > 0 && ctx?.startAsyncJob
					? setInterval(() => {
							if (!live() || writer.openQuestions.length > 0 || !writer.hasOutput) return;
							if (run.turn.waitingOn() && run.turn.quietMs >= after) split.resolve({});
						}, Math.min(WAIT_POLL_MS, Math.max(25, after / 4)))
					: undefined;
			timer?.unref?.();
			const steering = options?.liveSteering;
			if (steering) {
				void (async () => {
					while (!stop.signal.aborted) {
						await steering.wait(stop.signal);
						if (stop.signal.aborted) return;
						if (!live() || writer.openQuestions.length > 0 || !writer.hasOutput) {
							await (writer.hasOutput ? Bun.sleep(WAIT_POLL_MS) : Promise.race([Bun.sleep(WAIT_POLL_MS), writer.shown]));
							continue;
						}
						const claim = await steering.claim(stop.signal).catch(() => undefined);
						if (!claim) continue;
						const blocks = claim.messages.flatMap(message => userBlocks(message, false)).filter(block => !isJobNotice(block));
						if (blocks.length === 0 || !deliver(blocks)) {
							claim.reject();
							continue;
						}
						claim.accept();
						return;
					}
				})();
			}
			try {
				const outcome = await Promise.race([run.done.then(result => ({ result })), split.promise]);
				if ("result" in outcome) return outcome.result;
				const { steer, native } = outcome;
				const payload = deps.manager.splitTurn(session, steer);
				const buffer = new TurnBuffer();
				run.turn.setSink(buffer);
				if (!native) run.turn.bindSignal(undefined);
				let wait = held;
				if (ctx?.startAsyncJob && ((!steer && !native) || (frames && writer.hasPendingCommands))) {
					if (!wait) {
						const created = new BackgroundWait(ctx, () => void run.turn.cancel(new AgyError("cancelled", "An Antigravity background job was cancelled in OMP")));
						const unobserve = run.turn.observe(activity => created.activity(activity));
						void run.done.then(result => {
							unobserve();
							// A wake-up with nothing to show would be an empty reply: the jobs then end quietly.
							const quiet = result.outcome === "completed" && !detached.get(session.ompSessionId)?.buffer.hasOutput;
							created.finished(quiet ? undefined : result.outcome === "completed" ? "Antigravity finished its turn." : `Antigravity's turn ended (${result.outcome}).`);
							// Nothing left to show for a cancelled turn nobody is waiting on.
							if (result.outcome === "cancelled" && detached.get(session.ompSessionId)?.run === run) detached.delete(session.ompSessionId);
						});
						wait = created;
					}
					if (!steer && !native) wait.detach(run.turn.runningTools);
					if (frames) writer.parkCommands(run.turn, wait, frames);
				}
				detached.set(session.ompSessionId, { session, run, buffer, wait, native, steered: new Set((steer ?? []).flatMap(block => steeringKey(block) ?? [])) });
				writer.addUsage(undefined, session.usage);
				if (native) writer.requestTools(native, payload, CONTINUES);
				else writer.finish(payload, CONTINUES);
				return undefined;
			} finally {
				options?.signal?.removeEventListener("abort", interrupted);
				clearTimeout(batchTimer);
				bridge?.pause();
				if (steerable.get(session.ompSessionId) === steerNow) steerable.delete(session.ompSessionId);
				clearInterval(timer);
				stop.abort();
			}
		};

		void (async () => {
			let payload: AgyPayload | undefined;
			try {
				if (!config) throw asAgyError(configError, "protocol");
				if (!sessionId || side) {
					const prompt = options && composerPrompt(context.messages, options);
					if (!prompt) throw new AgyError("protocol", "Only OMP composer predictions are supported as Antigravity side requests.");
					const roster = deps.roster.roster;
					const selected = rosterModel(roster, model.id);
					if (!roster?.agentVersion || !Bun.semver.satisfies(roster.agentVersion, ">=1.5.29") || !selected?.offered || selected.selectable !== "verified") {
						throw new AgyError("model-selection", "Composer predictions require agy 1.5.29+ and a verified model. Run /antigravity refresh.");
					}
					// Use only a variant agy itself mapped to this model. Never substitute another provider.
					const variant = selected.variants.find(v => v.level === "low") ?? selected.variants.find(v => v.level === options?.reasoning);
					const prediction = await runPrediction({
						command: [resolveAgyBinary(config.agyPath).realPath], config, model: variant?.id ?? model.id, prompt,
						signal: options?.signal,
						isMainSession: id => deps.manager.sessions.some(session => session.agySessionId === id),
					});
					options?.signal?.throwIfAborted();
					writer.addUsage(prediction.usage, undefined);
					writer.text(prediction.text, undefined);
					writer.finish(undefined);
					return;
				}
				const shared = worker ? workerContext(ctx) : undefined;
				const held = detached.get(sessionId);
				const input = extractInput(context, deps.imagesSupported(), !!held?.native, () => branchOf(ctx));
				if (config.toolRendering === "native") frames = await cards?.prepare();
				// OMP's wake-up after Antigravity work it showed as jobs: Antigravity already has those results.
				let fresh = tools.length ? input.blocks : input.blocks.filter(block => !isJobNotice(block));
				const asker = createPermissionAsker(() => deps.contextFor(sessionId), cwd);
				const level = options?.reasoning === undefined || !model.reasoning ? undefined : String(options.reasoning);
				let result: TurnOutcome | undefined;
				let session: LiveSession | undefined;
				let run: TurnRun | undefined;
				let wait: BackgroundWait | undefined;

				if (held) {
					if (held.native) {
						// Validate the complete batch before answering any request. OMP may
						// finish siblings out of order, and several can have the same name.
						const results = new Map<string, ToolResultMessage>();
						for (let i = context.messages.length - 1; i >= input.since; i--) {
							const message = context.messages[i];
							if (message?.role === "toolResult") results.set(message.toolCallId, message);
						}
						if (input.payload?.sessionId !== held.session.agySessionId || input.payload.digest !== held.session.digest ||
							held.native.some(({ call }) => results.get(call.id)?.toolName !== call.name)) {
							cancelPendingTool(deps.manager, sessionId);
							throw new AgyError("replay-refused", "Missing or mismatched OMP tool result. Antigravity was stopped without repeating the call.");
						}
						for (const request of held.native) {
							const response = results.get(request.call.id)!;
							const content = response.content.filter(b => b.type === "text" || b.type === "image");
							// Deliver job notices once, without interrupting the pending MCP calls.
							if (request === held.native.at(-1)) {
								for (const block of fresh) if (block.type === "text" && isJobNotice(block)) content.push(block);
							}
							request.answer({ content, isError: response.isError });
						}
						fresh = fresh.filter(b => !isJobNotice(b));
					}
					// The turn this session's previous reply ended in goes on here.
					detached.delete(sessionId);
					({ session, run, wait } = held);
					wait?.attach();
					run.turn.setSink(writer);
					run.turn.bindSignal(options?.signal);
					held.buffer.replay(writer);
					fresh = fresh.filter(block => {
						const key = steeringKey(block);
						return key === undefined || !held.steered.has(key);
					});
					if (fresh.length > 0 && session.turn === run.turn && run.turn.phase !== "cancelling") {
						try {
							run.turn.steer(fresh);
							deps.manager.extendSegment(session, fresh, input.key);
							fresh = [];
						} catch {
							// The turn is ending: the input starts the next turn below.
						}
					}
					result = await drive(session, run, wait, config);
					if (!result) return;
					payload = result.payload;
					writer.addUsage(result.usage, session.usage);
				} else if (fresh.length === 0) {
					// Only OMP's wake-up for jobs of a turn that already ended: nothing to send.
					writer.finish(undefined);
					return;
				}

				if (fresh.length > 0 && (!result || result.outcome === "completed")) {
					// Before prepare: a re-run of an input that already ran tools must not open or restore anything.
					deps.manager.assertNotDelivered(sessionId, input.key);
					// A session imported from Antigravity (`/resume @agy`, `omp --from-agy`) continues that conversation.
					const imported = input.payload ? undefined : importedConversation(ctx, cwd);
					const prepared = await deps.manager.prepare(sessionId, cwd, input.payload ?? imported, config, workspaceDirectories(ctx), tools);
					session = prepared.session;
					// Hand over what this Antigravity conversation has not seen: the branch from before it
					// started (once), and what other models said since its last turn.
					const messages = context.messages;
					const priorHistory = !session.historyComplete;
					const history = held
						? []
						: session.turns === 0 && priorHistory
							? messages.slice(0, input.start)
							: [
									...(priorHistory ? historyBefore(messages, input.start, session.agySessionId) : []),
									// An imported transcript is that conversation's own history.
									...unseenMessages(messages, imported ? input.start : input.since, input.start),
								];
					const command = fresh[0]?.type === "text" && fresh[0].text.trimStart().startsWith("/");
					const todos = !command && ctx && config.toolRendering === "native" ? todoState(branchOf(ctx)) : undefined;
					const open = todos && todoHandoff(todos.restorable ?? todos.latest);
					if (ctx && !session.native && history.some(m => m.role === "toolResult" && m.toolName === "task" && isRecord(m.details) && isRecord(m.details.async))) {
						ctx.ui.notify("OMP agents stay in Agent Hub (Alt+A). Antigravity cannot resume them; launching replacements can duplicate work.", "warning");
					}
					const built = buildHandoff(history, open !== session.lastTodoHandoff ? open : undefined);
					const handoff = built && built.type === "text" && built.text !== session.lastHandoff ? built : undefined;
					const prompt = handoff ? [handoff, ...fresh] : fresh;
					// Lazy MCP tools otherwise compete with the built-ins by name alone. Put
					// current grants after history and before the unmodified user input.
					if (!command && session.native && session.runtime.initialize.agentCapabilities?.promptCapabilities?.embeddedContext === true) {
						const guide = session.native.context(tools, session.state.mode === "plan");
						if (guide) prompt.splice(handoff ? 1 : 0, 0, guide);
					}
					if (shared && session.origin === "new" && priorHistory) {
						prompt.unshift({ type: "text", text: `<task_context>\n${shared}\n</task_context>\n\n` });
					}
					await deps.manager.select(session, { modelId: model.id, ...(level ? { level } : {}) });
					// Recorded in this turn's payload, so a restored conversation does not get it again.
					session.historyComplete = true;
					try {
						run = await deps.manager.startTurn(session, prompt, input.key, writer, asker, options?.signal, config);
						if (todos) session.lastTodoHandoff = open;
					} catch (error) {
						session.historyComplete = !priorHistory;
						throw error;
					}
					result = await drive(session, run, undefined, config);
					if (!result) return;
					// Interrupted before Antigravity responded: hand the history over again.
					if (result.outcome === "cancelled" && !result.sawEvent) session.historyComplete = !priorHistory;
					else if (handoff?.type === "text") session.lastHandoff = handoff.text;
					payload = result.payload;
					writer.addUsage(result.usage, session.usage);
				}
				if (!result || !session) throw new AgyError("protocol", "No Antigravity turn ran for this reply");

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
				if (result.outcome === "cancelled" && session.workers?.count) {
					ctx?.ui.notify("Stopping the reply may leave Antigravity workers running. Check /antigravity status before restarting work.", "warning");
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

function branchOf(ctx: ExtensionContext | undefined): readonly unknown[] {
	try {
		return ctx?.sessionManager.getBranch() ?? [];
	} catch {
		return [];
	}
}

/** Workspace roots besides cwd (`/add-dir`, `--add-dir`); the live session manager has them. */
function workspaceDirectories(ctx: ExtensionContext | undefined): string[] {
	const manager: unknown = ctx?.sessionManager;
	if (!isRecord(manager) || typeof manager.getAdditionalDirectories !== "function") return [];
	const directories: unknown = manager.getAdditionalDirectories();
	return Array.isArray(directories) ? directories.filter((d): d is string => typeof d === "string") : [];
}

/** The Antigravity conversation an OMP session was imported from (OMP's `foreign_session_import` entry). */
function importedConversation(ctx: ExtensionContext | undefined, cwd: string): AgyPayload | undefined {
	for (const entry of branchOf(ctx)) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "foreign_session_import" || !isRecord(entry.data)) continue;
		const { source, sourceId, sourceCwd } = entry.data;
		if (source !== "agy" || typeof sourceId !== "string" || (sourceCwd !== undefined && sourceCwd !== cwd)) return undefined;
		return { type: "ompAntigravityAcp", v: 1, sessionId: sourceId, cwd, digest: `imported:${sourceId}`, turns: 1, history: true };
	}
	return undefined;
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
		...(deps.usage ? { usage: deps.usage } : {}),
	};
}
