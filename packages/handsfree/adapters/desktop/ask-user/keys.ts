/**
 * Keystroke mapper for the rpiv-ask-user-question dialog (pure).
 *
 * The dialog has no answer API; it is driven by keys. A parsed voice answer is turned into exactly the keys a
 * keyboard user would press, starting from the state every question starts in (first row focused, nothing
 * toggled, not in input mode). Verified against the package (state/key-router.ts) and in a real interactive pi:
 *
 *   rows of a single-select question: option 0..n-1, "Type something." (index n)
 *   rows of a multi-select question:  option 0..n-1, "Type something." (n), "Next" (n+1)
 *   Down moves, Space toggles (multi-select), Enter confirms (single) / commits on "Next" (multi),
 *   Enter in the "Type something." row commits the typed text, Escape cancels the whole questionnaire.
 *   After a question is confirmed in a multi-question dialog the next tab opens with row 0 focused again; after
 *   the last question the Submit tab opens with "Submit" focused, so one more Enter submits.
 *
 * Each returned string is one input unit (one escape sequence or one character) so the injector can emit them
 * one by one and the terminal-input hook can recognise its own keys.
 */
import type { PromptAnswer } from "../../../core/types.ts";

export const KEY = {
	down: "\x1b[B",
	enter: "\r",
	space: " ",
	escape: "\x1b",
} as const;

export interface AskQuestionShape {
	/** Author-defined options (without the "Type something." / "Next" rows the dialog appends). */
	optionCount: number;
	multiSelect: boolean;
}

export interface StepContext {
	/** The dialog has several questions and this is the last: a Submit tab follows and needs one more Enter. */
	submitTabFollows: boolean;
}

/** The answer cannot be expressed as keystrokes for this question (voice handling must not guess). */
export class UnsupportedAnswerError extends Error {}

const MAX_TEXT = 500;

/** Printable BMP text only: control chars (incl. ESC, newlines) -> space, astral chars dropped, collapsed, capped. */
export function sanitizeFreeText(text: string): string {
	let out = "";
	for (const ch of text.normalize("NFC")) {
		const cp = ch.codePointAt(0)!;
		if (cp > 0xffff) continue; // the TUI's stdin splitter breaks surrogate pairs apart
		out += cp < 0x20 || (cp >= 0x7f && cp < 0xa0) ? " " : ch;
	}
	return out.replace(/ +/g, " ").trim().slice(0, MAX_TEXT);
}

function repeat(key: string, n: number): string[] {
	return Array<string>(Math.max(0, n)).fill(key);
}

function typedText(text: string): string[] {
	const clean = sanitizeFreeText(text);
	if (!clean) throw new UnsupportedAnswerError("empty free-text answer");
	return [...clean];
}

export function keystrokesFor(q: AskQuestionShape, answer: PromptAnswer, ctx: StepContext): string[] {
	const submit = ctx.submitTabFollows ? [KEY.enter] : [];
	switch (answer.kind) {
		case "cancel":
			return [KEY.escape];
		case "yes":
		case "no":
			throw new UnsupportedAnswerError("yes/no is not a valid answer to an ask_user_question question");
		case "freetext": {
			// Same keys for both shapes: the "Type something." row sits right after the options, and Enter in it
			// commits the typed text (single: confirm; multi: commit with nothing else ticked).
			return [...repeat(KEY.down, q.optionCount), ...typedText(answer.text), KEY.enter, ...submit];
		}
		case "options": {
			const picks = [...new Set(answer.indices)].sort((a, b) => a - b);
			if (picks.length === 0) throw new UnsupportedAnswerError("no option selected");
			if (picks.some((i) => !Number.isInteger(i) || i < 0 || i >= q.optionCount)) {
				throw new UnsupportedAnswerError("option index out of range");
			}
			if (!q.multiSelect) {
				if (picks.length !== 1) throw new UnsupportedAnswerError("a single-select question takes one option");
				return [...repeat(KEY.down, picks[0]!), KEY.enter, ...submit];
			}
			const out: string[] = [];
			let row = 0;
			for (const i of picks) {
				out.push(...repeat(KEY.down, i - row), KEY.space);
				row = i;
			}
			out.push(...repeat(KEY.down, q.optionCount + 1 - row), KEY.enter, ...submit);
			return out;
		}
	}
}
