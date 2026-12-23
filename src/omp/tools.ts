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
	// agy's task ids aren't OMP jobs. Show the real action, not a misleading proc:// link.
	manage_task: input => {
		const id = shortTaskId(stringField(input, ["TaskId"]));
		return { name: "manage_task", arguments: id ? { ...input, TaskId: id } : input };
	},
	manage_subagents: input => ({ name: "manage_subagents", arguments: input }),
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
		const target = stringField(input, ["name"]);
		if (target && STOP_ACTIONS[action]) return { name: "write", arguments: { path: `proc://${target}/kill`, content: "" } };
		if (action !== "add") return { name: "swarm", arguments: input };
		const name = target ?? "worker";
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
		const command = stringField(input, COMMAND_KEYS) ?? event.title;
		const cwd = stringField(input, ["Cwd", "cwd"]);
		return { name: "bash", arguments: { command, ...(cwd ? { cwd } : {}) } };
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
	const path = diff?.path ?? stringField(event.rawInput, PATH_KEYS) ?? event.paths[0] ?? "";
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
	if (event.status === "failed") return textResult(event, "todo");
	const tasks = stepsOf(event) ?? [];
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName: "todo",
		content: [{ type: "text", text: tasks.map(t => `[${t.status === "completed" ? "x" : t.status === "in_progress" ? ">" : " "}] ${t.content}`).join("\n") }],
		isError: false,
		timestamp: Date.now(),
		// `view` here: the plan updates the session's todo list through the host bridge (`liveBridge`, todos.ts).
		details: { op: "view", phases: [{ name: PLAN_RESULT_PHASE, tasks }] },
	};
}

/** Actions of Antigravity's management tools that stop what they name. */
const STOP_ACTIONS: Record<string, true> = { kill: true, kill_all: true, terminate: true, stop: true, cancel: true };

/** `TaskId` as Antigravity reports it (`<conversation>/task-2`) without the conversation. */
function shortTaskId(id: string | undefined): string | undefined {
	return id?.split("/").at(-1) || undefined;
}

const MANAGEMENT_TOOLS: Record<string, true> = { manage_task: true, manage_subagents: true, swarm: true };

/** ACP completion describes the query, not whether the task it queried has finished. */
function managementResult(event: ToolEvent, toolName: string): ToolResultMessage {
	const output = event.output?.trim() || stringField(event.rawOutput, ["output"]);
	if (output || event.status === "failed" || toolName === "write") return textResult(event, toolName, output);
	return { role: "toolResult", toolCallId: event.id, toolName, content: [], isError: false, timestamp: Date.now() };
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
function textResult(event: ToolEvent, toolName: string, text = event.output): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName,
		content: [{ type: "text", text: text?.trim() || (event.status === "failed" ? "Failed" : "Done") }],
		isError: event.status === "failed",
		timestamp: Date.now(),
	};
}

// Strip only agy's envelope, never a marker printed by the command itself.
const COMMAND_HEADER = /^(?:(The tool's output was truncated[^\n]*\n\nHere is a preview with the middle of the output truncated:\n))?(?:Duration: ([^\n]+)\n)?Command exited with code (-?\d+)\.(?:\n\n(?:Command output:\n|No output from the command\.\s*$)|\s*$)/;
const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)$/;

/** Parse only the CLI's status header; a monitor must not copy the command's output. */
export function commandExitCode(text: string): number | undefined {
	const header = COMMAND_HEADER.exec(text);
	return header ? Number(header[3]) : undefined;
}

function commandOutput(raw: string) {
	const text = raw.replaceAll("\r\n", "\n");
	const header = COMMAND_HEADER.exec(text);
	const duration = header?.[2] && DURATION.exec(header[2]);
	const wallTimeMs = duration
		? Math.round(Number(duration[1] ?? 0) * 3600000 + Number(duration[2] ?? 0) * 60000 + Number(duration[3]) * (duration[4] === "ms" ? 1 : 1000))
		: undefined;
	let output = header ? (header[1] ?? "") + text.slice(header[0].length) : text;
	// Git and similar tools overwrite percentage progress in place. Keep the final frame.
	if (output.includes("\r")) output = output.replace(/^[^\r\n]*\d%[^\r\n]*\r(?=[^\r\n])/gm, "").replaceAll("\r", "\n");
	return { output, exitCode: header ? Number(header[3]) : undefined, wallTimeMs };
}

/** Keep the original text for history. OMP's code and Markdown renderers need unnumbered lines. */
function readDetails(text: string) {
	const header = /^(?:Showing lines (\d+)-(\d+) of (\d+)|Partial read \(lines (\d+)-(\d+) of (\d+)\)\. Showing bytes 0-(\d+) of (\d+) [^\n]*)\r?\n/.exec(text);
	if (!header) return undefined;
	const startLine = Number(header[1] ?? header[4]);
	const endLine = Number(header[2] ?? header[5]);
	const lines = text.slice(header[0].length).split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	const last = startLine + lines.length - 1;
	const partial = header[4] !== undefined;
	if (!lines.length || last > endLine || (!partial && last !== endLine)) return undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const prefix = `${startLine + i}:`;
		if (!line.startsWith(prefix)) return undefined;
		lines[i] = line.slice(prefix.length + (line[prefix.length] === " " ? 1 : 0));
	}
	const displayContent = { text: lines.join("\n"), startLine };
	const totalLines = Number(header[3] ?? header[6]);
	if (!partial) return { kind: "file", totalLines, displayContent };
	const truncation = {
		direction: "head", truncatedBy: "bytes", totalLines: Number(header[6]), totalBytes: Number(header[8]),
		outputLines: lines.length, outputBytes: Number(header[7]), shownRange: { start: startLine, end: last },
	};
	return { kind: "file", totalLines, displayContent, meta: { truncation } };
}

export function toOmpToolResult(event: ToolEvent, toolName: string): ToolResultMessage {
	if (event.name && MANAGEMENT_TOOLS[event.name] && toolName !== "task") return managementResult(event, toolName);
	if (toolName === "web_search") return searchResult(event);
	if (toolName === "task" && event.status === "completed" && !event.output?.trim()) {
		if (event.name === "invoke_subagent" || event.name === "swarm") {
			const role = stringField(event.rawInput, ["Role", "name"]);
			return textResult(event, toolName, `Antigravity accepted the launch${role ? `: ${role}` : ""}. This is not a completion report.`);
		}
		if (event.name === "schedule") return textResult(event, toolName, "Scheduled by Antigravity.");
	}
	if (toolName === "task" || toolName === "eval" || event.name === "send_message" || event.name === "define_subagent") return textResult(event, toolName);
	if (toolName === "edit" || toolName === "write") return fileResult(event, toolName);
	if (toolName === "todo") return stepsResult(event);
	const raw = event.rawOutput;
	const shell = toolName === "bash" ? commandOutput(isRecord(raw) && typeof raw.output === "string" ? raw.output : event.output ?? "") : undefined;
	const exitCode = exitCodeOf(raw) ?? shell?.exitCode;
	const failed = event.status === "failed" || (exitCode !== undefined && exitCode !== 0);
	const output = shell?.output ?? event.output;
	const parts: string[] = [];
	if (output?.trim()) parts.push(output.trimEnd());
	for (const diff of event.diffs ?? []) parts.push(`Edited ${diff.path}`);
	const details = toolName === "read" && !failed && output
		? readDetails(output)
		: exitCode !== undefined || shell?.wallTimeMs !== undefined
			? { ...(exitCode !== undefined ? { exitCode } : {}), ...(shell?.wallTimeMs !== undefined ? { wallTimeMs: shell.wallTimeMs, wallTimeNoticeEmitted: false } : {}) }
			: undefined;
	return {
		role: "toolResult",
		toolCallId: event.id,
		toolName,
		content: [{ type: "text", text: parts.join("\n") || (event.status === "failed" ? "Failed" : "(no output)") }],
		isError: failed,
		timestamp: Date.now(),
		...(details ? { details } : {}),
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
