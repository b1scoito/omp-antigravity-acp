/** A single text-only composer request. Never attach this process to the user's ACP conversation. */
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyError } from "../acp/errors.ts";
import type { PromptUsage } from "../acp/types.ts";
import type { AgyConfig } from "../config/schema.ts";
import { isRecord, optionalNumber } from "../util/guards.ts";
import { buildChildEnv } from "./process.ts";

// Strict headless mode denies approval prompts. Some tools (e.g. update_steps) have no
// permission resource, so the scratch workspace also hard-denies every tool before dispatch.
const POLICY = JSON.stringify({
	agentMode: "",
	toolPermission: "strict",
	permissions: { deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] },
});
const DENY = '{"decision":"deny","reason":"Composer predictions are text only"}';
const HOOKS = JSON.stringify({
	"omp-prediction": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: process.platform === "win32" ? "type .agents\\deny.json" : `echo '${DENY}'` }] }] },
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PredictionRequest {
	command: readonly string[];
	config: AgyConfig;
	model: string;
	prompt: string;
	signal?: AbortSignal;
	isMainSession(id: string): boolean;
}

interface PredictionResult {
	text: string;
	usage?: PromptUsage;
}

function invalidResponse(): AgyError {
	return new AgyError("protocol", "Antigravity did not return a valid isolated composer prediction");
}

/** Stream-json sends init before reading stdin. No history goes to an unverified process. */
async function runInWorkspace(request: PredictionRequest, cwd: string, env: Record<string, string>, own: (id: string) => void): Promise<PredictionResult> {
	const { command, model, config, signal } = request;
	await Bun.write(join(cwd, ".agents", "hooks.json"), HOOKS);
	if (process.platform === "win32") await Bun.write(join(cwd, ".agents", "deny.json"), DENY);
	signal?.throwIfAborted();
	const child = Bun.spawn([
		...command, "--model", model, "--settings", POLICY, "--disable-slash-commands",
		"--input-format", "stream-json", "--output-format", "stream-json", ...(config.sandbox ? ["--sandbox"] : []),
	], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
	let id: string | undefined;
	let result: PredictionResult | undefined;
	let attemptedTool = false;
	const abort = () => {
		// Before init, close input so the CLI can still identify its scratch conversation for cleanup.
		if (!id) child.stdin.end();
		else child.kill("SIGKILL");
	};
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const decoder = new TextDecoder();
		let pending = "";
		for await (const chunk of child.stdout) {
			pending += decoder.decode(chunk, { stream: true });
			if (pending.length > Math.min(config.maxFrameBytes, 2_000_000)) throw invalidResponse();
			let end: number;
			while ((end = pending.indexOf("\n")) >= 0) {
				const line = pending.slice(0, end).trim();
				pending = pending.slice(end + 1);
				if (!line) continue;
				const event: unknown = JSON.parse(line);
				if (!isRecord(event) || result) throw invalidResponse();
				if (!id) {
					const init = event.init;
					const candidate = event.conversation_id;
					if (event.event !== "init" || !isRecord(init) || init.cwd !== cwd || typeof candidate !== "string" || !UUID.test(candidate) || request.isMainSession(candidate)) throw invalidResponse();
					id = candidate;
					own(id);
					signal?.throwIfAborted();
					if (init.model !== model || init.permission_mode !== "strict") throw invalidResponse();
					child.stdin.write(`${JSON.stringify({ event: "user", message: { content: request.prompt } })}\n`);
					await child.stdin.end();
				} else if (event.event === "step_update") {
					if (isRecord(event.step_update) && event.step_update.step_type === "tool") attemptedTool = true;
				} else {
					const final = event.result;
					if (event.event !== "result" || !isRecord(final) || final.conversation_id !== id || final.status !== "SUCCESS" || final.num_turns !== 1 || final.finished_reason || typeof final.response !== "string") throw invalidResponse();
					const usage = final.usage;
					result = { text: attemptedTool ? "NO_PREDICTION" : final.response.trim() || "NO_PREDICTION" };
					if (isRecord(usage)) result.usage = {
						inputTokens: optionalNumber(usage.input_tokens), outputTokens: optionalNumber(usage.output_tokens),
						cachedReadTokens: optionalNumber(usage.cache_read_tokens), thoughtTokens: optionalNumber(usage.thinking_tokens),
					};
				}
			}
		}
		signal?.throwIfAborted();
		if (!result || pending.trim() || await child.exited !== 0) throw invalidResponse();
		return result;
	} catch (error) {
		if (signal?.aborted) throw new AgyError("cancelled", "Composer prediction cancelled");
		// Don't leak raw protocol output, history or CLI diagnostics to the session journal.
		throw error instanceof AgyError ? error : invalidResponse();
	} finally {
		signal?.removeEventListener("abort", abort);
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}

export async function runPrediction(request: PredictionRequest): Promise<PredictionResult> {
	request.signal?.throwIfAborted();
	const cwd = await mkdtemp(join(await realpath(tmpdir()), "omp-agy-predict-"));
	const env = buildChildEnv(request.config);
	let owned: string | undefined;
	try {
		return await runInWorkspace(request, cwd, env, id => { owned = id; });
	} finally {
		try {
			// Never use age, a prefix, --continue, or an id from generated text. The sole target is
			// the fresh UUID reported by init for this private workspace before the first prompt.
			if (owned && !request.isMainSession(owned)) {
				const clean = Bun.spawn([...request.command, "conversations", "clean", "--yes", owned], {
					cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000, killSignal: "SIGKILL",
				});
				if (await clean.exited !== 0) throw new AgyError("runtime-terminated", "Antigravity could not remove the temporary prediction conversation");
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	}
}
