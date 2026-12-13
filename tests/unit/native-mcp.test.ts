import { describe, expect, test } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai";
import { NativeMcp, type NativeRequest, SERVER_NAME } from "../../src/sessions/native-mcp.ts";

const tool = { name: "write", description: "Write a file", parameters: { type: "object" } } as Tool;
const input = { ServerName: SERVER_NAME, ToolName: "omp_write", Arguments: { path: "file", content: "test" } };

function client(bridge: NativeMcp) {
	const server = bridge.descriptor;
	if (!("url" in server)) throw new Error("Expected HTTP MCP");
	const headers = Object.fromEntries(server.headers.map(h => [h.name, h.value]));
	return (conversation = "one", args = input.Arguments, auth = headers) => fetch(server.url, {
		method: "POST", headers: auth,
		body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
			params: { name: input.ToolName, arguments: args, _meta: { "antigravity.google/conversation_id": conversation } } }),
	});
}

describe("session-bound OMP MCP grants", () => {
	test("pruned tools remain discoverable without recommending revoked or plan-blocked writes", async () => {
		const task = { name: "task", description: "", parameters: { type: "object", required: ["tasks", "i"] } } as Tool;
		const wait = { name: "wait", description: "", parameters: { type: "object" } } as Tool;
		const bridge = new NativeMcp([task, wait, tool]);
		try {
			const server = bridge.descriptor;
			if (!("url" in server)) throw new Error("Expected HTTP MCP");
			const response = await fetch(server.url, {
				method: "POST", headers: Object.fromEntries(server.headers.map(h => [h.name, h.value])),
				body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
			});
			const { result } = await response.json() as { result: { tools: { description: string }[] } };
			expect(result.tools[0]?.description).toContain("solutionSpace");
			expect(result.tools[0]?.description).toContain("brief intent");
			expect(result.tools[1]?.description).toContain("OMP jobs");
			const guide = bridge.context([task, wait], false);
			if (guide?.type !== "resource") throw new Error("Missing MCP context");
			expect(guide.resource.text).toContain("omp_task");
			expect(guide.resource.text).not.toContain("omp_write");
			const plan = bridge.context([task, wait, tool], true);
			if (plan?.type !== "resource") throw new Error("Missing plan context");
			expect(plan.resource.text).toContain("omp_wait");
			expect(plan.resource.text).not.toContain("omp_task");
			expect(plan.resource.text).not.toContain("omp_write");
			expect(bridge.context([], false)).toBeUndefined();
		} finally {
			bridge.close();
		}
	});

	test("only the announced arguments in the owning conversation can consume a grant, once", async () => {
		const bridge = new NativeMcp([tool]);
		try {
			const call = client(bridge);
			const ready = Promise.withResolvers<NativeRequest>();
			bridge.listen("one", () => {
				const request = bridge.take([tool], false);
				if (request) ready.resolve(request);
			});
			bridge.observe("call", input, false);
			expect((await call("one", input.Arguments, {})).status).toBe(403);
			expect(await (await call("other")).json()).toMatchObject({ result: { isError: true } });
			expect(await (await call("one", { ...input.Arguments, path: "different" })).json()).toMatchObject({ result: { isError: true } });
			const pending = call();
			const request = await ready.promise;
			expect(request.call.arguments).toEqual(input.Arguments);
			expect(await (await call()).json()).toMatchObject({ result: { isError: true } });
			bridge.endTurn();
			expect(await (await pending).json()).toMatchObject({ result: { isError: true, content: [{ text: "The OMP turn ended." }] } });
		} finally {
			bridge.close();
		}
	});

	test("HTTP can arrive before the matching ACP announcement without losing the request", async () => {
		const bridge = new NativeMcp([tool]);
		try {
			const call = client(bridge);
			let executions = 0;
			bridge.listen("one", () => {
				const request = bridge.take([tool], false);
				if (!request) return;
				executions++;
				request.answer({ content: [{ type: "text", text: "saved" }], isError: false });
			});
			const early = call();
			// Let the server handle a second request before delivering the ACP event.
			await call("other");
			expect(executions).toBe(0);
			bridge.observe("write", input, false);
			expect(await (await early).json()).toMatchObject({ result: { content: [{ text: "saved" }], isError: false } });
			expect(executions).toBe(1);
		} finally {
			bridge.close();
		}
	});

	test("plan mode and revoked tools cannot dispatch a write", async () => {
		const bridge = new NativeMcp([tool]);
		try {
			const call = client(bridge);
			for (const plan of [true, false]) {
				bridge.listen("one", () => bridge.take(plan ? [tool] : [], plan));
				bridge.observe("write", input, false);
				expect(await (await call()).json()).toMatchObject({ result: { isError: true } });
			}
		} finally {
			bridge.close();
		}
	});
});
