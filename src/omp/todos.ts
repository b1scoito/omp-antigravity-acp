/**
 * Antigravity's plan (`update_steps`, at most 12 steps, no phases) inside the session's todo list.
 *
 * The plan updates the list instead of replacing it: a step whose text matches a task anywhere in
 * the list sets that task's status (in its own phase), other steps are Antigravity's own tasks in a
 * `Tasks` phase, and Antigravity's own tasks it dropped from its plan leave the list. Everything else
 * in the list stays as it is.
 *
 * Version 0.2.0 replaced the whole list with the plan. Those snapshots (every task one of
 * Antigravity's steps) were never the user's list: `/antigravity todos` puts back the list before
 * them, with the plan's progress merged in.
 */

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
	if (message.details.op === "view") return undefined;
	const phases = phasesOf(message.details.phases);
	return phases ? { phases, synced: false } : undefined;
}

/** Antigravity's plans recorded on the branch (this extension's `todo` results), oldest first. */
function plansOf(branch: readonly unknown[]): string[][] {
	const plans: string[][] = [];
	for (const entry of branch) {
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const message = entry.message;
		if (message.role !== "toolResult" || message.toolName !== "todo" || !isRecord(message.details) || message.details.op !== "view") continue;
		const phases = phasesOf(message.details.phases);
		if (phases?.length === 1 && phases[0]?.name === PLAN_RESULT_PHASE) plans.push(phases[0].tasks.map(task => task.content));
	}
	return plans;
}

/** A synced snapshot that is only a plan of Antigravity's: the whole-list replacement of 0.2.0. */
function isPlanOnly(snapshot: Snapshot, plans: ReadonlySet<string>): boolean {
	const tasks = snapshot.phases.flatMap(phase => phase.tasks);
	return snapshot.synced && tasks.length > 0 && tasks.every(task => plans.has(task.content));
}

export interface TodoState {
	/** The session's todo list as OMP holds it (its newest snapshot). */
	latest: TodoPhase[];
	/**
	 * When the newest snapshots replaced the list with Antigravity's plan (0.2.0): the list
	 * before them, with the plan merged in. Undefined otherwise.
	 */
	restorable: TodoPhase[] | undefined;
	/** Antigravity's previous plan (its own tasks it may have dropped since). */
	previousPlan: string[];
}

export function todoState(branch: readonly unknown[]): TodoState {
	const plans = plansOf(branch);
	const planTexts = new Set(plans.flat());
	const previousPlan = plans.at(-1) ?? [];
	let latest: TodoPhase[] | undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const snapshot = snapshotOf(branch[i]);
		if (!snapshot) continue;
		latest ??= snapshot.phases;
		if (isPlanOnly(snapshot, planTexts)) continue;
		// The newest list that was the user's: restorable when plan-only replacements followed it.
		const restorable =
			snapshot.phases !== latest && snapshot.phases.length > 0 ? mergePlan(snapshot.phases, latest.flatMap(phase => phase.tasks), previousPlan) : undefined;
		return { latest, restorable, previousPlan };
	}
	return { latest: latest ?? [], restorable: undefined, previousPlan };
}

/** The list with Antigravity's plan merged in (see the module comment). */
export function mergePlan(base: readonly TodoPhase[], plan: readonly TodoTask[], previousPlan: readonly string[]): TodoPhase[] {
	const steps = new Map(plan.map(step => [step.content, step]));
	const dropped = new Set(previousPlan.filter(content => !steps.has(content)));
	const placed = new Set<string>();
	const merged: TodoPhase[] = [];
	for (const phase of base) {
		const tasks: TodoTask[] = [];
		for (const task of phase.tasks) {
			const step = steps.get(task.content);
			if (step) {
				placed.add(task.content);
				tasks.push({ content: task.content, status: step.status });
			} else if (!(phase.name === PLAN_PHASE && dropped.has(task.content))) {
				tasks.push(task);
			}
		}
		if (tasks.length > 0 || phase.tasks.length === 0) merged.push({ name: phase.name, tasks });
	}
	const added = plan.filter(step => !placed.has(step.content));
	if (added.length > 0) {
		const own = merged.find(phase => phase.name === PLAN_PHASE);
		if (own) own.tasks.push(...added);
		else merged.push({ name: PLAN_PHASE, tasks: [...added] });
	}
	return merged;
}
