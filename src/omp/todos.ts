/**
 * Antigravity's plan (`update_steps`, at most 12 steps, no phases) inside the session's todo list.
 *
 * Seed an empty list, but never infer that a broad goal replaces a user's tasks. Only explicit
 * references or unique titles advance existing tasks. Old plan-only and mixed lists are repairable
 * through /antigravity todos, never by deleting a phase on the strength of its name.
 */

import { scrubSecrets } from "../diagnostics/redact.ts";
import { isRecord } from "../util/guards.ts";
import type { TodoTask } from "./live-settle.ts";

export interface TodoPhase {
	name: string;
	tasks: TodoTask[];
}

/** Phase OMP files new provider-owned tasks under (its Cursor sync and `todo init` default). */
export const PLAN_PHASE = "Tasks";
/** Phase of this extension's own plan results in the transcript (display only). */
export const PLAN_RESULT_PHASE = "Antigravity plan";
const USER_TODO_EDIT = "user_todo_edit";

const STATUSES: Record<string, TodoTask["status"]> = { pending: "pending", in_progress: "in_progress", completed: "completed", abandoned: "abandoned", blocked: "pending" };

function phasesOf(value: unknown): TodoPhase[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const phases: TodoPhase[] = [];
	for (const phase of value) {
		if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) return undefined;
		const tasks: TodoTask[] = [];
		for (const task of phase.tasks) {
			if (!isRecord(task) || typeof task.content !== "string") return undefined;
			tasks.push({ content: task.content, status: STATUSES[String(task.status)] ?? "pending" });
		}
		phases.push({ name: phase.name, tasks });
	}
	return phases;
}

interface Snapshot {
	phases: TodoPhase[];
	/** Written by a sync (`user_todo_edit`), not by OMP's `todo` tool. */
	synced: boolean;
}

/** OMP's own rule for a canonical todo snapshot on the branch (tools/todo.ts `canonicalTodoPhases`). */
function snapshotOf(entry: unknown): Snapshot | undefined {
	if (!isRecord(entry)) return undefined;
	if (entry.type === "custom" && entry.customType === USER_TODO_EDIT && isRecord(entry.data)) {
		const phases = phasesOf(entry.data.phases);
		return phases ? { phases, synced: true } : undefined;
	}
	if (entry.type !== "message" || !isRecord(entry.message)) return undefined;
	const message = entry.message;
	if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError === true || !isRecord(message.details)) return undefined;
	if (message.details.op === "view" || message.details.superseded === true) return undefined;
	const phases = phasesOf(message.details.phases);
	return phases ? { phases, synced: false } : undefined;
}

/** Old versions saved the short plan on a view card, separate from the session-wide snapshot. */
function legacyPlan(entry: unknown): TodoTask[] | undefined {
	if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return undefined;
	const m = entry.message;
	if (m.role !== "toolResult" || m.toolName !== "todo" || m.isError || !isRecord(m.details) || m.details.op !== "view") return undefined;
	const phases = phasesOf(m.details.phases);
	return phases?.length === 1 && phases[0]?.name === PLAN_RESULT_PHASE ? phases[0].tasks : undefined;
}

export interface TodoState {
	latest: TodoPhase[];
	restorable?: TodoPhase[];
	/** A previous extra phase was verified, but its newest replacement has no result on this branch. */
	confirmRemoval?: TodoTask[];
	/** Identity of the durable edit, to distinguish a new user edit from a pending bridge write. */
	source?: unknown;
}

function sameTitles(tasks: TodoTask[], plan: TodoTask[]): boolean {
	if (tasks.length !== plan.length) return false;
	const titles = new Set(plan.map(task => task.content));
	return tasks.every(task => titles.delete(task.content));
}

/** Recover only from an identifiable plan, and never cross a newer native list. */
export function todoState(branch: readonly unknown[]): TodoState {
	let i = branch.length;
	let snapshot: Snapshot | undefined;
	while (i > 0 && !snapshot) snapshot = snapshotOf(branch[--i]);
	if (!snapshot) return { latest: [] };
	const latest = snapshot.phases;
	const entry = branch[i];
	const state: TodoState = { latest, source: isRecord(entry) && typeof entry.id === "string" ? entry.id : entry };
	const extra = latest.find(phase => phase.name === PLAN_PHASE);
	if (!snapshot.synced || !extra?.tasks.length) return state;

	// The bridge can journal the edit before the call result. Look on both sides of the edit.
	let matched = false;
	const seenPlans = new Set<string>();
	const seenExtras = new Set<string>();
	const signature = (tasks: TodoTask[]) => JSON.stringify(tasks.map(t => t.content).sort());
	let verifiedEarlier = false;
	for (let j = branch.length - 1; j >= 0; j--) {
		const plan = legacyPlan(branch[j]);
		if (plan) {
			if (!matched) matched = sameTitles(extra.tasks, plan);
			if (!matched && !verifiedEarlier) {
				const key = signature(plan);
				seenPlans.add(key);
				verifiedEarlier = seenExtras.has(key);
			}
			continue;
		}
		if (j >= i) continue;
		const before = snapshotOf(branch[j]);
		if (!before) continue;
		const earlier = before.phases.find(phase => phase.name === PLAN_PHASE);
		if (before.synced && earlier) {
			if (before.phases.length > 1 && !matched && !verifiedEarlier) {
				const key = signature(earlier.tasks);
				seenExtras.add(key);
				verifiedEarlier = seenPlans.has(key);
			}
			continue;
		}
		if (!before.phases.length || earlier || (!matched && !verifiedEarlier)) break;
		if (latest.length === 1) {
			if (matched) state.restorable = mergePlan(before.phases, extra.tasks);
		} else {
			// The Cursor bridge drops empty phases. Recover their positions, but keep all current
			// statuses. If the user changed the structure, don't guess which tasks to remove.
			const original = latest.filter(phase => phase !== extra);
			const filled = before.phases.filter(phase => phase.tasks.length);
			const intact = filled.length === original.length && filled.every((phase, index) => {
				const current = original[index];
				return current && current.name === phase.name && sameTitles(current.tasks, phase.tasks);
			});
			if (intact) {
				let index = 0;
				state.restorable = before.phases.map(phase => phase.tasks.length ? original[index++]! : phase);
				if (!matched) state.confirmRemoval = extra.tasks;
			}
		}
		break;
	}
	return state;
}

function title(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Stable across reordering, invalidated by a rename. No positional or fuzzy matching. */
function reference(phase: string, task: string): string {
	return `[omp:${Bun.hash(`${phase}\0${task}`).toString(16)}]`;
}

const REF = /^\[omp:[0-9a-f]+\]/i;

/** Only open rows, as conversation history, not an instruction to work through the list. */
export function todoHandoff(phases: TodoPhase[]): string | undefined {
	const rows: string[] = [];
	let budget = 24_000;
	for (const phase of phases) {
		for (const task of phase.tasks) {
			if (task.status !== "pending" && task.status !== "in_progress") continue;
			const row = JSON.stringify([reference(phase.name, task.content), phase.name, task.content, task.status]).replaceAll("<", "\\u003c");
			if (row.length > budget) continue;
			rows.push(row);
			budget -= row.length + 1;
		}
	}
	if (!rows.length) return undefined;
	return scrubSecrets([
		"### Open Oh My Pi todos (context only, not new requests)",
		"Rows: [reference, phase, title, status]. In update_steps, a step advances an existing todo by its exact title or by starting its title with that todo's [omp:…] reference. Only include relevant steps, at most 12 at a time.",
		...rows,
	].join("\n"));
}

/** No changes return the same snapshot so an unrelated plan never causes a session write. */
export function mergePlan(base: TodoPhase[], plan: readonly TodoTask[], legacyExtra = false): TodoPhase[] {
	if (!plan.length) return base;
	if (!base.length) return [{ name: PLAN_PHASE, tasks: [...plan] }];
	const targets = new Map<string, TodoTask | undefined>();
	const add = (key: string, task: TodoTask) => targets.set(key, targets.has(key) ? undefined : task);
	for (const phase of base) {
		// Until explicit repair, don't advance the stale side list or lose its rows.
		if (legacyExtra && phase.name === PLAN_PHASE) continue;
		for (const task of phase.tasks) {
			add(title(task.content), task);
			add(reference(phase.name, task.content), task);
		}
	}
	const updates = new Map<TodoTask, TodoTask["status"]>();
	for (const step of plan) {
		const key = title(step.content);
		const original = targets.get(REF.exec(key)?.[0] ?? key);
		if (!original || original.status === "completed" || original.status === "abandoned") continue;
		if (step.status === "pending" || step.status === original.status) continue;
		updates.set(original, step.status);
	}
	if (!updates.size) return base;
	return base.map(phase => ({
		name: phase.name,
		tasks: phase.tasks.map(task => {
			const status = updates.get(task);
			return status ? { ...task, status } : task;
		}),
	}));
}
