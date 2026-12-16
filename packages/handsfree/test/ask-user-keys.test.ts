import { test } from "node:test";
import assert from "node:assert/strict";
import { KEY, keystrokesFor, sanitizeFreeText, UnsupportedAnswerError, type AskQuestionShape } from "../adapters/desktop/ask-user/keys.ts";

const D = KEY.down;
const E = KEY.enter;
const S = KEY.space;
const single = (optionCount: number): AskQuestionShape => ({ optionCount, multiSelect: false });
const multi = (optionCount: number): AskQuestionShape => ({ optionCount, multiSelect: true });
const keys = (q: AskQuestionShape, a: Parameters<typeof keystrokesFor>[1], submitTabFollows = false) => keystrokesFor(q, a, { submitTabFollows });
const rep = (k: string, n: number): string[] => Array<string>(n).fill(k);

test("single-select: option i = Down x i, Enter (the exact keys a keyboard user presses)", () => {
	assert.deepEqual(keys(single(3), { kind: "options", indices: [0] }), [E]);
	assert.deepEqual(keys(single(3), { kind: "options", indices: [2] }), [D, D, E]);
});

test("single-select: free text = Down to the 'Type something.' row, type, Enter", () => {
	assert.deepEqual(keys(single(3), { kind: "freetext", text: "hi" }), [D, D, D, "h", "i", E]);
});

test("single-select: more than one option, or an index outside the options, is refused, never guessed", () => {
	assert.throws(() => keys(single(3), { kind: "options", indices: [0, 1] }), UnsupportedAnswerError);
	assert.throws(() => keys(single(3), { kind: "options", indices: [3] }), UnsupportedAnswerError);
	assert.throws(() => keys(single(3), { kind: "options", indices: [-1] }), UnsupportedAnswerError);
	assert.throws(() => keys(single(3), { kind: "options", indices: [] }), UnsupportedAnswerError);
});

test("multi-select: Space toggles each chosen row, then Down to the Next row and Enter", () => {
	// rows: 0 Ham, 1 Cheese, 2 Olives, 3 Type something., 4 Next
	assert.deepEqual(keys(multi(3), { kind: "options", indices: [0, 2] }), [S, D, D, S, D, D, E]);
	assert.deepEqual(keys(multi(3), { kind: "options", indices: [1] }), [D, S, D, D, D, E]);
	assert.deepEqual(keys(multi(2), { kind: "options", indices: [0, 1] }), [S, D, S, D, D, E]);
});

test("multi-select: indices are de-duplicated and walked in ascending order", () => {
	assert.deepEqual(keys(multi(3), { kind: "options", indices: [2, 0, 2] }), keys(multi(3), { kind: "options", indices: [0, 2] }));
});

test("multi-select: free text goes on the 'Type something.' row after the toggles", () => {
	assert.deepEqual(keys(multi(3), { kind: "freetext", text: "ok" }), [...rep(D, 3), "o", "k", E]);
});

test("multi-select: an empty selection is refused", () => {
	assert.throws(() => keys(multi(3), { kind: "options", indices: [] }), UnsupportedAnswerError);
});

test("cancel = Escape for either question shape", () => {
	assert.deepEqual(keys(single(3), { kind: "cancel" }), [KEY.escape]);
	assert.deepEqual(keys(multi(3), { kind: "cancel" }), [KEY.escape]);
});

test("yes/no cannot be injected into ask_user_question (options carry the meaning)", () => {
	assert.throws(() => keys(single(2), { kind: "yes" }), UnsupportedAnswerError);
	assert.throws(() => keys(single(2), { kind: "no" }), UnsupportedAnswerError);
});

test("the last question of a multi-question dialog is followed by Enter on the Submit tab", () => {
	assert.deepEqual(keys(single(3), { kind: "options", indices: [1] }, true), [D, E, E]);
	assert.deepEqual(keys(multi(3), { kind: "options", indices: [0] }, true), [S, D, D, D, D, E, E]);
	assert.deepEqual(keys(single(2), { kind: "freetext", text: "x" }, true), [D, D, "x", E, E]);
	// cancel closes the whole dialog by itself
	assert.deepEqual(keys(single(3), { kind: "cancel" }, true), [KEY.escape]);
});

test("free text is split per character and sanitised", () => {
	assert.deepEqual(keys(single(2), { kind: "freetext", text: "日本 é" }).slice(2, -1), ["日", "本", " ", "é"]);
	assert.throws(() => keys(single(2), { kind: "freetext", text: "  \n " }), UnsupportedAnswerError);
	assert.throws(() => keys(single(2), { kind: "freetext", text: "😀" }), UnsupportedAnswerError);
});

test("sanitizeFreeText: control chars and newlines become spaces, astral chars and ESC bytes never reach the dialog, length capped", () => {
	assert.equal(sanitizeFreeText("a\nb\tc\x1b[Bd\r"), "a b c [Bd");
	assert.equal(sanitizeFreeText("hello 😀 world"), "hello world");
	assert.equal(sanitizeFreeText("  many   spaces "), "many spaces");
	assert.equal(sanitizeFreeText("x".repeat(900)).length, 500);
	assert.equal(sanitizeFreeText("\x7f\x00"), "");
});
