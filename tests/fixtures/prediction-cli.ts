import { appendFileSync, existsSync } from "node:fs";

const [record, scenario, ...args] = process.argv.slice(2);
if (!record) throw new Error("missing record");
const id = "11111111-2222-4333-8444-555555555555";
const log = (entry: unknown) => appendFileSync(record, `${JSON.stringify(entry)}\n`);
const frame = (entry: unknown) => process.stdout.write(`${JSON.stringify(entry)}\n`);
if (args[0] === "conversations") {
	log({ cleanup: args });
} else {
	const model = args[args.indexOf("--model") + 1];
	const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
	const cwd = process.cwd();
	log({ cwd });
	if (!existsSync(".agents/hooks.json") || args.includes("--dangerously-skip-permissions") || args.includes("--continue")) throw new Error("unsafe setup");
	frame({ event: "init", conversation_id: scenario === "bad-id" ? "--older-than" : id, init: {
		model: scenario === "wrong-model" ? "different" : model, cwd: scenario === "wrong-workspace" ? "/elsewhere" : cwd,
		permission_mode: scenario === "permissive" ? "auto" : settings.toolPermission,
	} });
	const line = await Bun.stdin.text();
	if (line) {
		const message = JSON.parse(line);
		log({ prompt: message.message.content });
		if (scenario === "abort") {
			setInterval(() => {}, 1000);
		} else {
			if (scenario === "tool") frame({ event: "step_update", step_update: { step_type: "tool", state: "ERROR" } });
			frame({ event: "result", result: {
				conversation_id: scenario === "different-id" ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" : id,
				status: "SUCCESS", num_turns: 1, response: "Run the tests\n", usage: { input_tokens: 20, output_tokens: 5, cache_read_tokens: 10 },
			} });
		}
	}
}
