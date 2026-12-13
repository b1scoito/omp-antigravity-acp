import { describe, expect, test } from "bun:test";
import { mergePlan, todoHandoff, todoState, type TodoPhase } from "../../src/omp/todos.ts";

const list: TodoPhase[] = [
	{ name: "Build", tasks: [{ content: "Compile", status: "completed" }, { content: "Link", status: "pending" }] },
	{ name: "Ship", tasks: [{ content: "Release", status: "pending" }, { content: "Announce", status: "pending" }] },
];

const todoCall = (phases: TodoPhase[]) => ({ type: "message", message: { role: "toolResult", toolName: "todo", isError: false, details: { op: "init", phases } } });
const planResult = (steps: string[]) => ({
	type: "message",
	message: { role: "toolResult", toolName: "todo", isError: false, details: { op: "view", phases: [{ name: "Antigravity plan", tasks: steps.map(content => ({ content, status: "pending" })) }] } },
});
const sync = (phases: TodoPhase[]) => ({ type: "custom", customType: "user_todo_edit", data: { phases } });

describe("Antigravity's plan in the session's todo list", () => {
	test("a broad goal never displaces, reopens or adds tasks to an existing list", () => {
		const merged = mergePlan(list, [
			{ content: " link  ", status: "in_progress" },
			{ content: "Compile", status: "pending" },
			{ content: "Finish shipping", status: "completed" },
		]);
		expect(merged).toEqual([
			{ name: "Build", tasks: [{ content: "Compile", status: "completed" }, { content: "Link", status: "in_progress" }] },
			list[1]!,
		]);
		expect(mergePlan(merged, [{ content: "Build", status: "completed" }])).toBe(merged);
		expect(mergePlan(merged, [])).toBe(merged);
	});

	test("a short step can advance an explicitly referenced task after reordering but not after renaming", () => {
		const context = todoHandoff(list)!;
		expect(context).not.toContain("Compile");
		const ref = context.match(/\[omp:[0-9a-f]+\]/)?.[0];
		const step = { content: `${ref} Build`, status: "completed" as const };
		const updated = mergePlan([...list].reverse(), [step]);
		expect(updated[1]?.tasks[1]).toEqual({ content: "Link", status: "completed" });
		const renamed = [{ name: "Build", tasks: [{ content: "Link preview", status: "pending" as const }] }];
		expect(mergePlan(renamed, [step])).toEqual(renamed);
	});

	test("ambiguous titles and stale steps cannot choose a task or reopen a completed one", () => {
		const duplicates = ["Build", "Ship"].map(name => ({ name, tasks: [{ content: "Test", status: "pending" as const }] }));
		expect(mergePlan(duplicates, [{ content: "Test", status: "completed" }])).toBe(duplicates);
		expect(mergePlan(list, [{ content: "Compile", status: "in_progress" }])).toBe(list);
	});

	test("removes only a verified extra plan and recovers the original phase layout and current progress", () => {
		const original = [list[0]!, { name: "Later", tasks: [] }, list[1]!];
		const progress = mergePlan(list, [{ content: "Link", status: "completed" }]);
		const goals = { name: "Tasks", tasks: [{ content: "Cleanup", status: "pending" as const }, { content: "Publish build", status: "completed" as const }] };
		const mixed = sync([...progress, goals]);
		const plan = planResult(["Publish build", "Cleanup"]);
		const state = todoState([todoCall(original), mixed, plan]);
		expect(state.restorable).toEqual([progress[0]!, original[1]!, progress[1]!]);
		expect(todoState([todoCall(original), mixed, planResult(["Cleanup"])]).restorable).toBeUndefined();
		expect(todoState([todoCall([...list, goals]), mixed, plan]).restorable).toBeUndefined();
		plan.message.isError = true;
		expect(todoState([todoCall(original), mixed, plan]).restorable).toBeUndefined();
	});

	test("an unjournaled replacement of a previously verified plan needs explicit confirmation", () => {
		const extra = (content: string) => ({ name: "Tasks", tasks: [{ content, status: "in_progress" as const }] });
		const entries = [todoCall(list), sync([...list, extra("Old")]), planResult(["Old"]), sync([...list, extra("New")])];
		const state = todoState(entries);
		expect(state.restorable).toEqual(list);
		expect(state.confirmRemoval).toEqual(extra("New").tasks);
		const advanced = mergePlan(state.latest, [{ content: "New", status: "completed" }, { content: "Link", status: "completed" }], true);
		expect(advanced.at(-1)).toEqual(extra("New"));
		expect(advanced[0]?.tasks[1]?.status).toBe("completed");
		expect(todoState([...entries, planResult(["New"])]).confirmRemoval).toBeUndefined();
	});

	test("a list replaced by a plan (0.2.0) is restorable with the plan's progress", () => {
		const branch = [todoCall(list), planResult(["Link", "Polish docs"]), sync([{ name: "Tasks", tasks: [{ content: "Link", status: "completed" }, { content: "Polish docs", status: "in_progress" }] }])];
		const state = todoState(branch);
		expect(state.latest).toEqual([{ name: "Tasks", tasks: [{ content: "Link", status: "completed" }, { content: "Polish docs", status: "in_progress" }] }]);
		expect(state.restorable).toEqual([
			{ name: "Build", tasks: [{ content: "Compile", status: "completed" }, { content: "Link", status: "completed" }] },
			{ name: "Ship", tasks: [{ content: "Release", status: "pending" }, { content: "Announce", status: "pending" }] },
		]);
	});

	test("a list the plan only updated, or one the user replaced, is not restorable", () => {
		expect(todoState([todoCall(list), planResult(["Link"]), sync(mergePlan(list, [{ content: "Link", status: "completed" }]))]).restorable).toBeUndefined();
		expect(todoState([todoCall(list), todoCall([{ name: "New", tasks: [{ content: "Other", status: "pending" }] }])]).restorable).toBeUndefined();
		expect(todoState([]).latest).toEqual([]);
	});
});
