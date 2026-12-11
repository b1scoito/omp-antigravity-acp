import { describe, expect, test } from "bun:test";
import { mergePlan, todoState, type TodoPhase } from "../../src/omp/todos.ts";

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
	test("steps update matching tasks in their own phases; the rest of the list stays", () => {
		const merged = mergePlan(list, [{ content: "Link", status: "in_progress" }, { content: "Write changelog", status: "pending" }], []);
		expect(merged).toEqual([
			{ name: "Build", tasks: [{ content: "Compile", status: "completed" }, { content: "Link", status: "in_progress" }] },
			{ name: "Ship", tasks: [{ content: "Release", status: "pending" }, { content: "Announce", status: "pending" }] },
			{ name: "Tasks", tasks: [{ content: "Write changelog", status: "pending" }] },
		]);
	});

	test("Antigravity's own tasks it dropped from its plan leave the list; the user's tasks never do", () => {
		const before = mergePlan(list, [{ content: "Write changelog", status: "pending" }, { content: "Release", status: "in_progress" }], []);
		const after = mergePlan(before, [{ content: "Tag v2", status: "pending" }], ["Write changelog", "Release"]);
		expect(after.find(phase => phase.name === "Ship")?.tasks.map(t => t.content)).toEqual(["Release", "Announce"]);
		expect(after.find(phase => phase.name === "Tasks")?.tasks).toEqual([{ content: "Tag v2", status: "pending" }]);
	});

	test("a list replaced by a plan (0.2.0) is restorable with the plan's progress", () => {
		const branch = [todoCall(list), planResult(["Link", "Polish docs"]), sync([{ name: "Tasks", tasks: [{ content: "Link", status: "completed" }, { content: "Polish docs", status: "in_progress" }] }])];
		const state = todoState(branch);
		expect(state.latest).toEqual([{ name: "Tasks", tasks: [{ content: "Link", status: "completed" }, { content: "Polish docs", status: "in_progress" }] }]);
		expect(state.restorable).toEqual([
			{ name: "Build", tasks: [{ content: "Compile", status: "completed" }, { content: "Link", status: "completed" }] },
			{ name: "Ship", tasks: [{ content: "Release", status: "pending" }, { content: "Announce", status: "pending" }] },
			{ name: "Tasks", tasks: [{ content: "Polish docs", status: "in_progress" }] },
		]);
	});

	test("a list the plan only updated, or one the user replaced, is not restorable", () => {
		expect(todoState([todoCall(list), planResult(["Link"]), sync(mergePlan(list, [{ content: "Link", status: "completed" }], []))]).restorable).toBeUndefined();
		expect(todoState([todoCall(list), todoCall([{ name: "New", tasks: [{ content: "Other", status: "pending" }] }])]).restorable).toBeUndefined();
		expect(todoState([]).latest).toEqual([]);
	});
});
