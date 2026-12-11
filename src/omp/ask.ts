/**
 * Antigravity's questions (`ask_question`) asked with OMP's own ask dialog. Antigravity cannot ask
 * over ACP: it ends its turn with the question as text and waits for the next prompt, so the answer
 * is sent as that prompt and the reply continues in the same OMP message, like OMP's `ask` tool.
 */

import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AskQuestion } from "./tools.ts";

export interface AskAnswer {
	question: AskQuestion;
	answer: string;
}

/** The user's answers, or undefined when there is no UI or the dialog was dismissed. */
export async function askUser(ctx: ExtensionContext | undefined, questions: AskQuestion[], signal: AbortSignal | undefined): Promise<AskAnswer[] | undefined> {
	if (!ctx?.hasUI || signal?.aborted) return undefined;
	const dialogOptions = signal ? { signal } : {};
	if (ctx.ui.askDialog) {
		const result = await ctx.ui.askDialog(
			questions.map(q => ({ id: q.id, question: q.question, options: q.options, ...(q.multi ? { multi: true } : {}) })),
			dialogOptions,
		);
		if (result?.kind !== "submit" || signal?.aborted) return undefined;
		const answers: AskAnswer[] = [];
		for (const question of questions) {
			const item = result.results.find(r => r.id === question.id);
			const parts = [...(item?.selectedOptions ?? []), ...(item?.customInput?.trim() ? [item.customInput.trim()] : [])];
			if (item?.note?.trim()) parts.push(`(${item.note.trim()})`);
			if (parts.length > 0) answers.push({ question, answer: parts.join(", ") });
		}
		return answers.length > 0 ? answers : undefined;
	}
	const answers: AskAnswer[] = [];
	for (const question of questions) {
		const answer =
			question.options.length > 0
				? await ctx.ui.select(question.question, question.options.map(o => o.label), dialogOptions)
				: await ctx.ui.input(question.question, undefined, dialogOptions);
		if (!answer?.trim() || signal?.aborted) return undefined;
		answers.push({ question, answer: answer.trim() });
	}
	return answers;
}

/** The prompt that answers Antigravity: the answer itself, or each question with its answer. */
export function answerPrompt(answers: AskAnswer[]): string {
	const [only] = answers;
	if (answers.length === 1 && only) return only.answer;
	return answers.map(a => `${a.question.question}\n${a.answer}`).join("\n\n");
}
