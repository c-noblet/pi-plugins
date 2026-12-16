/**
 * Keystroke mapper for pi's generic `ctx.ui.select / confirm / input` dialogs (pure).
 *
 * Verified live in pi 1.1.0 : the selector takes Down / Enter / Esc, `confirm` is
 * a select of [Yes, No] with Yes focused (Enter = true, Down+Enter = false, Esc = cancel), `input` takes typed
 * characters and Enter. Each returned string is one input unit.
 */
import type { PromptAnswer } from "../../../core/types.ts";
import { KEY, sanitizeFreeText, UnsupportedAnswerError } from "../ask-user/keys.ts";

export interface GenericShape {
	kind: "confirm" | "select" | "input";
	optionCount: number;
}

export function genericKeystrokes(shape: GenericShape, answer: PromptAnswer): string[] {
	if (answer.kind === "cancel") return [KEY.escape];
	switch (shape.kind) {
		case "confirm":
			if (answer.kind === "yes") return [KEY.enter];
			if (answer.kind === "no") return [KEY.down, KEY.enter];
			throw new UnsupportedAnswerError("a confirm dialog takes yes, no or cancel");
		case "select": {
			if (answer.kind !== "options") throw new UnsupportedAnswerError("a select dialog takes one of its options");
			const picks = [...new Set(answer.indices)];
			const i = picks[0];
			if (picks.length !== 1 || i === undefined || !Number.isInteger(i) || i < 0 || i >= shape.optionCount) {
				throw new UnsupportedAnswerError("option index out of range or not a single choice");
			}
			return [...Array<string>(i).fill(KEY.down), KEY.enter];
		}
		case "input": {
			if (answer.kind !== "freetext") throw new UnsupportedAnswerError("an input dialog takes text");
			const clean = sanitizeFreeText(answer.text);
			if (!clean) throw new UnsupportedAnswerError("empty free-text answer");
			return [...clean, KEY.enter];
		}
	}
}
