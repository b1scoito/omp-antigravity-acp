/**
 * `/antigravity delegate <task>`: run a task on Antigravity as an external agent through OMP's
 * `ctx.startAgent`. It appears in the Agent Hub, roster, tray and `agent://` like a subagent; operator
 * messages during a turn steer Antigravity natively, messages after a turn continue the same
 * Antigravity conversation. OMP's main session and model are untouched.
 */

import { randomUUID } from "node:crypto";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAgentRunContext, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { AgyError } from "../acp/errors.ts";
import type { AgyPayload } from "../sessions/manager.ts";
import type { ToolEvent } from "../sessions/turn.ts";
import { createPermissionAsker } from "./permissions.ts";
import { API_ID, PROVIDER_ID } from "./ids.ts";
import type { ExtensionState } from "./state.ts";
import { MessageWriter } from "./writer.ts";

const HUB_EXECUTED = Symbol("antigravity.hub.executed");

export async function startDelegate(
	state: ExtensionState,
	ctx: ExtensionCommandContext,
	task: string,
	thinkingLevel: string | undefined,
): Promise<void> {
	if (!ctx.startAgent) {
		throw new AgyError("protocol", "This OMP session cannot host external agents (ctx.startAgent is unavailable here, e.g. without a job manager).");
	}
	const { config } = state.loadConfig(ctx.cwd);
	const cwd = ctx.cwd;
	const key = `hub-${randomUUID()}`;
	// Same model and level as the session when it runs on Antigravity; otherwise Antigravity's own default.
	const level = ctx.model?.reasoning && thinkingLevel && thinkingLevel !== "off" && thinkingLevel !== "inherit" ? thinkingLevel : undefined;
	const target = ctx.model?.provider === PROVIDER_ID ? { modelId: ctx.model.id, ...(level ? { level } : {}) } : undefined;
	let payload: AgyPayload | undefined;
	let turnNumber = 0;

	const runTurn = async (text: string, agent: ExtensionAgentRunContext): Promise<string> => {
		const { session } = await state.manager.prepare(key, cwd, payload, config);
		if (target) await state.manager.select(session, target);
		agent.setActivity(`Antigravity ${session.state.model ?? "default model"}${session.state.level ? `:${session.state.level}` : ""}`);
		const toolResults: ToolResultMessage[] = [];
		const writer = new MessageWriter({ id: session.state.model ?? "default", provider: PROVIDER_ID, api: API_ID }, { push() {} }, {
			toolRendering: config.toolRendering,
			// The transcript is only displayed, never run by an agent loop: any marker keeps the calls inert.
			executedMarker: HUB_EXECUTED,
			onToolResult: result => toolResults.push(result),
			onStatus: status => {
				if (status) agent.setActivity(status);
			},
		});
		const sink = {
			text: writer.text.bind(writer),
			thinking: writer.thinking.bind(writer),
			status: writer.status.bind(writer),
			tool(event: ToolEvent) {
				if (event.phase === "start") agent.setActivity(`${event.kind ?? "tool"}: ${event.title}`);
				writer.tool(event);
			},
		};
		turnNumber++;
		const result = await state.manager.runTurn(
			session,
			[{ type: "text", text }],
			`${key}:${turnNumber}`,
			sink,
			createPermissionAsker(() => ctx, cwd),
			agent.signal,
			config,
		);
		payload = result.payload;
		writer.addUsage(result.usage, session.usage);
		if (result.outcome === "completed") writer.finish(payload);
		else writer.fail(result.error ?? new AgyError("protocol", "turn ended"), payload, result.outcome === "cancelled");
		agent.append([writer.output, ...toolResults]);
		if (result.outcome !== "completed") throw result.error ?? new AgyError("protocol", "Antigravity turn did not complete");
		return result.finalText || writer.output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("").trim();
	};

	const started = await ctx.startAgent(
		{
			name: "antigravity",
			agent: "antigravity",
			description: task.length > 80 ? `${task.slice(0, 79)}…` : task,
			task,
			model: `${PROVIDER_ID}/${target?.modelId ?? "default"}`,
			onMessage(message) {
				const turn = state.manager.session(key)?.turn;
				if (!turn) throw new Error("Antigravity is between turns; send the message again to start the next one");
				turn.steer([{ type: "text", text: message.text }]);
			},
			onFollowUp: (message, turn) => runTurn(message.text, turn),
		},
		agent => runTurn(task, agent),
	);
	ctx.ui.notify(`Antigravity agent ${started.id} started; follow it in the Agent Hub (agent://${started.id}).`, "info");
}
