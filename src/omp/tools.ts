/**
 * Antigravity's own tool calls as OMP tool calls, so they render with OMP's native tool cards.
 *
 * The calls are marked as already executed (OMP's provider-executed marker), so OMP never runs them;
 * their results are handed to OMP as tool-result messages. Commands, reads, edits, writes, plan steps,
 * background-work management and questions map onto OMP's `bash`, `read`, `edit`, `write`, `todo`,
 * `task`, `eval`, `web_search` and `ask` cards (management as `proc://` reads and kills); every other Antigravity tool keeps its own name and arguments. Results also settle
 * the card live (see `liveBridge`).
 */

import { PLAN_RESULT_PHASE } from "./todos.ts";
import { readFileSync, statSync } from "node:fs";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { editDiffString } from "@oh-my-pi/pi-natives";
import type { ToolEvent } from "../sessions/turn.ts";
import { isRecord } from "../util/guards.ts";

export interface OmpToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

function stringField(input: unknown, keys: readonly string[]): string | undefined {
	if (!isRecord(input)) return undefined;
	for (const key of keys) {
		const value = input[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

const COMMAND_KEYS = ["CommandLine", "command", "Command", "cmd"];
const PATH_KEYS = ["AbsolutePath", "path", "Path", "FilePath", "TargetFile", "file_path"];

/** One question of an `ask` call, in OMP's ask-tool shape. */
export interface AskQuestion {
	id: string;
	question: string;
	options: Array<{ label: string }>;
	multi?: boolean;
}

/**
 * Antigravity's `ask_question` (it cannot ask over ACP, so it ends the turn and repeats the question
 * as text) as OMP `ask` questions; undefined for any other call.
 */
export function askQuestionsOf(event: Pick<ToolEvent, "name" | "rawInput">): AskQuestion[] | undefined {
	if (event.name !== "ask_question" || !isRecord(event.rawInput) || !Array.isArray(event.rawInput.questions)) return undefined;
	const questions: AskQuestion[] = [];
	for (const [index, item] of event.rawInput.questions.entries()) {
		if (!isRecord(item) || typeof item.question !== "string") continue;
		const options = Array.isArray(item.options)
			? item.options.flatMap(option => (typeof option === "string" ? [{ label: option }] : isRecord(option) && typeof option.label === "string" ? [{ label: option.label }] : []))
			: [];
		questions.push({ id: `q${index + 1}`, question: item.question, options, ...(item.multi === true || item.multiSelect === true ? { multi: true } : {}) });
	}
	return questions.length > 0 ? questions : undefined;
}

/** Antigravity's replace-in-file tools (`edit_file` and its older names). */
const REPLACE_TOOLS: Record<string, true> = { edit_file: true, replace_file_content: true, multi_replace_file_content: true };
/** Antigravity's whole-file write tools. */
const WRITE_TOOLS: Record<string, true> = { write_file: true, write_to_file: true };
/** Files larger than this are not read for an edit preview. */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

interface Replacement {
	target: string;
	replacement: string;
}

function replacementsOf(input: Record<string, unknown>): Replacement[] {
	const list = Array.isArray(input.Edits) ? input.Edits : Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : [input];
	return list.flatMap(item => {
		const target = stringField(item, ["Target", "TargetContent", "old_string"]);
		const replacement = isRecord(item) ? (item.Replacement ?? item.ReplacementContent ?? item.new_string) : undefined;
		return target !== undefined && typeof replacement === "string" ? [{ target, replacement }] : [];
	});
}

/**
 * The edit as OMP's numbered diff, before Antigravity applies it (OMP shows a card's diff from its
 * arguments while the result is pending): the replacements applied to the file as it is now, or
 * each replacement on its own when the file or a target cannot be found.
 */
export function editPreview(path: string, replacements: readonly Replacement[]): string | undefined {
	if (replacements.length === 0) return undefined;
	try {
		if (statSync(path).size <= PREVIEW_MAX_BYTES) {
			const before = readFileSync(path, "utf8");
			let after = before;
			for (const { target, replacement } of replacements) {
				const at = target ? after.indexOf(target) : -1;
				if (at < 0) throw new Error("target not found");
				after = after.slice(0, at) + replacement + after.slice(at + target.length);
			}
			return editDiffString(before, after, path).diff;
		}
	} catch {
		// Fall through to the replacements on their own.
	}
	return replacements.map(r => editDiffString(r.target, r.replacement, path).diff).join("\n");
}

type StepStatus = "pending" | "in_progress" | "completed" | "abandoned";
const STEP_STATUS: Record<string, StepStatus> = { pending: "pending", in_progress: "in_progress", done: "completed", completed: "completed", cancelled: "abandoned", skipped: "abandoned" };

/** Antigravity's plan steps (`update_steps`) as OMP todo tasks. */
export function stepsOf(event: Pick<ToolEvent, "name" | "rawInput">): Array<{ content: string; status: StepStatus }> | undefined {
	if (event.name !== "update_steps" || !isRecord(event.rawInput) || !Array.isArray(event.rawInput.steps)) return undefined;
	return event.rawInput.steps.flatMap(step =>
		isRecord(step) && typeof step.title === "string" ? [{ content: step.title, status: STEP_STATUS[String(step.status)] ?? "pending" }] : [],
	);
}

/** OMP's line selector for a read (`:50-80`, `:50-`), from Antigravity's 1-based inclusive range. */
function lineRange(input: Record<string, unknown>): string {
	const start = typeof input.StartLine === "number" ? input.StartLine : undefined;
	const end = typeof input.EndLine === "number" ? input.EndLine : undefined;
	if (start === undefined && end === undefined) return "";
	return `:${start ?? 1}-${end ?? ""}`;
}

function appendPreview(path: string, content: string): string | undefined {
	let before = "";
	try {
		if (statSync(path).size <= PREVIEW_MAX_BYTES) before = readFileSync(path, "utf8");
	} catch {
		// A new file: the whole content is added.
	}
	return editDiffString(before, before + content, path).diff || undefined;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The timing of a `schedule` call, as a job label (a cron expression or a delay, then the prompt). */
function scheduleLabel(input: Record<string, unknown>): string {
	const prompt = stringField(input, ["Prompt"]) ?? "";
	const cron = stringField(input, ["CronExpression"]);
	const when = cron ? `cron ${cron}` : typeof input.DurationSeconds === "number" ? `in ${input.DurationSeconds}s` : "scheduled";
	return prompt ? `${when}: ${prompt.split("\n")[0]}` : when;
}

/** Antigravity's agent-management tools, background work and messages as OMP's own cards. */
const SPECIAL_CALLS: Record<string, (input: Record<string, unknown>, event: ToolEvent) => OmpToolCall | undefined> = {
	// A background task check: OMP's job card (`wait`).
	// Background work is read and stopped the way OMP's agents do it: `read proc://<id>`, `proc://`
	// (the list), and a write to `proc://<id>/kill`.
	manage_task: input => {
		const action = (stringField(input, ["Action"]) ?? "status").toLowerCase();
		const id = shortTaskId(stringField(input, ["TaskId"]));
		if (action === "list" || !id) return { name: "read", arguments: { path: "proc://" } };
		if (STOP_ACTIONS[action]) return { name: "write", arguments: { path: `proc://${id}/kill`, content: "" } };
		if (action === "send_input") return { name: "write", arguments: { path: `proc://${id}`, content: stringField(input, ["Input"]) ?? "" } };
		return { name: "read", arguments: { path: `proc://${id}` } };
	},
	manage_subagents: input => {
		const action = (stringField(input, ["Action"]) ?? "list").toLowerCase();
		if (action === "list") return { name: "read", arguments: { path: "proc://" } };
		const ids = strings(input.ConversationIds);
		return { name: "write", arguments: { path: `proc://${action === "kill_all" || ids.length === 0 ? "*" : ids.join(",")}/kill`, content: "" } };
	},
	// A timer or cron job that prompts Antigravity later: a background agent run.
	schedule: input => ({ name: "task", arguments: { name: "schedule", agent: "timer", task: scheduleLabel(input) } }),
	// A subagent run: OMP's task card.
	invoke_subagent: input => {
		const workspace = stringField(input, ["Workspace"]);
		return {
			name: "task",
			arguments: {
				name: stringField(input, ["Role"]) ?? "subagent",
				agent: stringField(input, ["TypeName"]) ?? "subagent",
				task: stringField(input, ["Prompt"]) ?? "",
				...(workspace === "branch" || workspace === "share" ? { isolated: true } : {}),
			},
		};
	},
	swarm: input => {
		const action = stringField(input, ["action"]) ?? "status";
		const name = stringField(input, ["name"]) ?? "worker";
		if (STOP_ACTIONS[action]) return { name: "write", arguments: { path: `proc://${name}/kill`, content: "" } };
		if (action !== "add") return { name: "read", arguments: { path: action === "status" ? "proc://" : `proc://swarm/${action}` } };
		const brief = stringField(input, ["brief"]) ?? "";
		const slices = strings(input.tasks);
		const copies = typeof input.n === "number" && input.n > 1 ? input.n : 1;
		const isolated = input.workspace === "branch" || input.workspace === "share";
		if (slices.length > 0 || copies > 1) {
			const count = slices.length > 0 ? slices.length : copies;
			return {
				name: "task",
				arguments: {
					tasks: Array.from({ length: count }, (_, i) => ({
						name: `${name}-${i + 1}`,
						agent: "swarm",
						task: slices[i] ? `${brief}\n\n${slices[i]}`.trim() : brief,
						...(isolated ? { isolated: true } : {}),
					})),
				},
			};
		}
		return { name: "task", arguments: { name, agent: "swarm", task: brief, ...(isolated ? { isolated: true } : {}) } };
	},
	// A subagent definition: an agent file, as OMP's own agents are defined.
	define_subagent: input => {
		const name = stringField(input, ["Name"]) ?? "subagent";
		const description = stringField(input, ["Description"]) ?? "";
		const content = `---\nname: ${name}\ndescription: ${description.replace(/\n/g, " ")}\n---\n\n${stringField(input, ["SystemPrompt"]) ?? ""}`;
		return { name: "write", arguments: { path: `agents/${name}.md`, content } };
	},
	// A message to another agent: OMP writes messages to `agent://<id>`.
	send_message: input => ({
		name: "write",
		arguments: { path: `agent://${stringField(input, ["Recipient"]) ?? "agent"}`, content: stringField(input, ["Message"]) ?? "" },
	}),
	search_web: input => {
		const query = stringField(input, ["query"]) ?? "";
		const domain = stringField(input, ["domain"]);
		return { name: "web_search", arguments: { query: domain ? `${query} site:${domain}` : query } };
	},
	// A workflow is a Python script Antigravity runs: OMP's eval cell.
	run_workflow: input => {
		const description = stringField(input, ["Description"]);
		const scriptPath = stringField(input, ["ScriptPath"]);
		const code = stringField(input, ["Script"]) ?? `# ${scriptPath ?? "workflow"}${isRecord(input.Args) ? `\n# args: ${JSON.stringify(input.Args)}` : ""}`;
		return { name: "eval", arguments: { cells: [{ language: "python", code, ...(description ? { title: description } : {}) }] } };
	},
};

export function toOmpToolCall(event: ToolEvent): OmpToolCall {
	const questions = askQuestionsOf(event);
	if (questions) return { name: "ask", arguments: { questions } };
	const steps = stepsOf(event);
	if (steps) {
		// The card's head names the change, like OMP's own todo calls.
		const current = steps.find(s => s.status === "in_progress");
		const args = current
			? { op: "start", task: current.content }
			: steps.every(s => s.status === "completed")
				? { op: "done", task: steps.map(s => s.content) }
				: { op: "init", items: steps.map(s => s.content) };
		return { name: "todo", arguments: args };
	}
	const input = isRecord(event.rawInput) ? event.rawInput : {};
	const special = event.name ? SPECIAL_CALLS[event.name]?.(input, event) : undefined;
	if (special) return special;
	const filePath = stringField(input, PATH_KEYS) ?? event.paths[0];
	if (event.name && REPLACE_TOOLS[event.name] && filePath) {
		const preview = editPreview(filePath, replacementsOf(input));
		return { name: "edit", arguments: { path: filePath, ...(preview ? { previewDiff: preview } : {}) } };
	}
	if (event.name && WRITE_TOOLS[event.name] && filePath) {
		const content = stringField(input, ["Content", "CodeContent", "content"]) ?? "";
		if (input.Append === true) {
			// An append is an edit at the end of the file, shown as its diff.
			const preview = appendPreview(filePath, content);
			return { name: "edit", arguments: { path: filePath, ...(preview ? { previewDiff: preview } : {}) } };
		}
		return { name: "write", arguments: { path: filePath, content } };
	}
	if (event.kind === "execute") {
		const command = stringField(event.rawInput, COMMAND_KEYS) ?? event.title;
		return { name: "bash", arguments: { command } };
	}
	if (event.kind === "read") {
		const path = stringField(event.rawInput, PATH_KEYS) ?? event.paths[0];
		if (path) return { name: "read", arguments: { path: `${path}${lineRange(input)}` } };
	}
	const name = event.name ?? (event.kind ? `antigravity_${event.kind}` : "antigravity_tool");
	return { name, arguments: isRecord(event.rawInput) ? event.rawInput : { title: event.title } };
}

function exitCodeOf(rawOutput: unknown): number | undefined {
	if (!isRecord(rawOutput)) return undefined;
	const code = rawOutput.exit_code ?? rawOutput.exitCode;
	return typeof code === "number" ? code : undefined;
}

function fileResult(event: ToolEvent, toolName: string): ToolResultMessage {
	const [diff] = event.diffs ?? [];
	const failed = event.status === "failed";
	const rendered = diff && !failed ? editDiffString(diff.oldText ?? "", diff.newText, diff.path) : undefined;
	const path = diff?.path ?? event.paths[0] ?? "";
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName,
		content: [{ type: "text", text: failed ? event.output?.trim() || "Failed" : `${diff?.oldText === undefined && toolName === "write" ? "Wrote" : "Updated"} ${path}` }],
		isError: failed,
		timestamp: Date.now(),
		details: {
			diff: rendered?.diff ?? "",
			path,
			...(rendered?.firstChangedLine ? { firstChangedLine: rendered.firstChangedLine } : {}),
			...(diff && diff.oldText === undefined ? { op: "create" } : {}),
		},
	};
}

function stepsResult(event: ToolEvent): ToolResultMessage {
	const tasks = stepsOf(event) ?? [];
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName: "todo",
		content: [{ type: "text", text: tasks.map(t => `[${t.status === "completed" ? "x" : t.status === "in_progress" ? ">" : " "}] ${t.content}`).join("\n") }],
		isError: event.status === "failed",
		timestamp: Date.now(),
		// `view` here: the plan updates the session's todo list through the host bridge (`liveBridge`, todos.ts).
		details: { op: "view", phases: [{ name: PLAN_RESULT_PHASE, tasks }] },
	};
}

/** Actions of Antigravity's management tools that stop what they name. */
const STOP_ACTIONS: Record<string, true> = { kill: true, kill_all: true, terminate: true, stop: true, cancel: true };

/** A background job as OMP's `proc://` reads report it. */
interface ProcJob {
	id: string;
	type: string;
	status: "running" | "completed" | "failed" | "cancelled";
	label: string;
	durationMs: number;
	resultText?: string;
}

/** `TaskId` as Antigravity reports it (`<conversation>/task-2`) without the conversation. */
function shortTaskId(id: string | undefined): string | undefined {
	return id?.split("/").at(-1) || undefined;
}

/** Management tools whose cards are `proc://` reads and kills. */
const MANAGEMENT_TOOLS: Record<string, true> = { manage_task: true, manage_subagents: true, swarm: true };

/**
 * Results of background-work management, in OMP's `proc://` read shape (`details.proc`) where the
 * card is a read. Antigravity names a task by id only, so a task's command is the newest command of
 * this reply still running (it runs long commands in the background).
 */
/** A command of this reply still running. */
export interface RunningCommand {
	command: string;
	startedAt: number;
}

function managementResult(event: ToolEvent, toolName: string, running: readonly RunningCommand[]): ToolResultMessage {
	const input = isRecord(event.rawInput) ? event.rawInput : {};
	const output = event.output?.trim() ?? "";
	const failed = event.status === "failed";
	const base = { role: "toolResult" as const, toolCallId: event.id, toolName, isError: failed, timestamp: Date.now() };
	const action = (stringField(input, ["Action", "action"]) ?? "").toLowerCase();
	if (toolName === "read" && event.name === "manage_task") {
		const id = shortTaskId(stringField(input, ["TaskId"]));
		if (id && action !== "list") {
			const newest = running.at(-1);
			const job: ProcJob = {
				id,
				type: "bash",
				status: failed ? "failed" : newest ? "running" : "completed",
				label: newest?.command ?? id,
				durationMs: newest ? Date.now() - newest.startedAt : 0,
				...(output ? { resultText: output } : {}),
			};
			return { ...base, content: [{ type: "text", text: output || `${id}: ${job.status}` }], details: { proc: { job, ...(output ? { log: output } : {}) } } };
		}
		const now = Date.now();
		const jobs: ProcJob[] = running.map((r, i) => ({ id: `task-${i + 1}`, type: "bash", status: "running", label: r.command, durationMs: now - r.startedAt }));
		return { ...base, content: [{ type: "text", text: output || (jobs.length ? jobs.map(j => `${j.id} ${j.label}`).join("\n") : "No background tasks.") }], ...(output ? {} : { details: { proc: { jobs } } }) };
	}
	return { ...base, content: [{ type: "text", text: output || (failed ? "Failed" : toolName === "write" ? "Done" : "No output") }] };
}

function searchResult(event: ToolEvent): ToolResultMessage {
	const input = isRecord(event.rawInput) ? event.rawInput : {};
	const answer = event.output?.trim() ?? "";
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName: "web_search",
		// agy 1.5.29 reports a search's completion without its results; only the model sees them.
		content: [{ type: "text", text: answer || "Antigravity does not share search results with the editor." }],
		isError: event.status === "failed",
		timestamp: Date.now(),
		...(answer ? { details: { response: { provider: "antigravity", answer, searchQueries: [stringField(input, ["query"]) ?? ""] } } } : {}),
	};
}

/** Tools whose results are their own text (subagent launches, workflows, messages, definitions). */
function textResult(event: ToolEvent, toolName: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName,
		content: [{ type: "text", text: event.output?.trim() || (event.status === "failed" ? "Failed" : "Done") }],
		isError: event.status === "failed",
		timestamp: Date.now(),
	};
}

/**
 * A command's own output, as OMP's bash card shows it: Antigravity wraps it in
 * "Duration: …\nCommand exited with code N.\n\nCommand output:\n…" (or "No output from the command.").
 */
export function commandOutputText(raw: string): string {
	const text = raw.replace(/\r\n/g, "\n");
	const marker = text.indexOf("Command output:\n");
	if (marker >= 0) return text.slice(marker + "Command output:\n".length);
	return /^(?:Duration: [^\n]*\n)?Command exited with code -?\d+\.\s*(?:No output from the command\.)?\s*$/.test(text) ? "" : text;
}

/** `running`: commands of this reply still running (for background-task checks). */
export function toOmpToolResult(event: ToolEvent, toolName: string, running: readonly RunningCommand[] = []): ToolResultMessage {
	if (event.name && MANAGEMENT_TOOLS[event.name] && toolName !== "task") return managementResult(event, toolName, running);
	if (toolName === "web_search") return searchResult(event);
	if (toolName === "task" || toolName === "eval" || event.name === "send_message" || event.name === "define_subagent") return textResult(event, toolName);
	if (toolName === "edit" || toolName === "write") return fileResult(event, toolName);
	if (toolName === "todo") return stepsResult(event);
	const exitCode = exitCodeOf(event.rawOutput);
	// A command's own output reads like OMP's bash card; agy's text wraps it in "Command exited…".
	const commandOutput =
		toolName === "bash" && isRecord(event.rawOutput) && typeof event.rawOutput.output === "string" ? commandOutputText(event.rawOutput.output) : undefined;
	const parts: string[] = [];
	if (commandOutput !== undefined) {
		if (commandOutput.trim()) parts.push(commandOutput.trimEnd());
	} else if (event.output?.trim()) {
		parts.push(event.output.trimEnd());
	}
	for (const diff of event.diffs ?? []) parts.push(`Edited ${diff.path}`);
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName,
		content: [{ type: "text", text: parts.join("\n") || (event.status === "failed" ? "Failed" : "(no output)") }],
		isError: event.status === "failed" || (exitCode !== undefined && exitCode !== 0),
		timestamp: Date.now(),
		...(exitCode === undefined ? {} : { details: { exitCode } }),
	};
}

/** Result for a call the turn ended without reporting (cancelled, failed, runtime exit). */
export function unfinishedToolResult(id: string, toolName: string): ToolResultMessage {
	if (toolName === "ask") return askResult(id, undefined);
	return {
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text: "Antigravity did not report a result before the turn ended." }],
		isError: true,
		timestamp: Date.now(),
	};
}

/** A call still running when its reply ended because the Antigravity turn goes on in the next one. */
export function continuingToolResult(id: string, toolName: string, note: string): ToolResultMessage {
	return { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text: note }], isError: false, timestamp: Date.now() };
}

/** The user's answers to an `ask` call (undefined: not answered here; the question stays in the reply). */
export function askResult(id: string, answers: Array<{ question: AskQuestion; answer: string }> | undefined): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "ask",
		content: [{ type: "text", text: answers ? answers.map(a => `${a.question.question}\n${a.answer}`).join("\n\n") : "Not answered here; the question is in Antigravity's reply." }],
		isError: false,
		timestamp: Date.now(),
		details: { answers: (answers ?? []).map(a => ({ name: a.question.id, question: a.question.question, answer: a.answer })) },
	};
}
