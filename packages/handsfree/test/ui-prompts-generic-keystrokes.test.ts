import { test } from "node:test";
import assert from "node:assert/strict";
import { genericKeystrokes } from "../adapters/desktop/ui-prompts/generic-keystrokes.ts";
import { UnsupportedAnswerError } from "../adapters/desktop/ask-user/keys.ts";

const D = "\x1b[B", E = "\r", ESC = "\x1b";

test("confirm = select [Yes, No]: yes = Enter, no = Down Enter, cancel = Esc", () => {
	const c = { kind: "confirm", optionCount: 0 } as const;
	assert.deepEqual(genericKeystrokes(c, { kind: "yes" }), [E]);
	assert.deepEqual(genericKeystrokes(c, { kind: "no" }), [D, E]);
	assert.deepEqual(genericKeystrokes(c, { kind: "cancel" }), [ESC]);
	assert.throws(() => genericKeystrokes(c, { kind: "options", indices: [0] }), UnsupportedAnswerError);
	assert.throws(() => genericKeystrokes(c, { kind: "freetext", text: "x" }), UnsupportedAnswerError);
});
test("select: Down x index, Enter; range-checked; no free text", () => {
	const s = { kind: "select", optionCount: 3 } as const;
	assert.deepEqual(genericKeystrokes(s, { kind: "options", indices: [0] }), [E]);
	assert.deepEqual(genericKeystrokes(s, { kind: "options", indices: [2] }), [D, D, E]);
	assert.deepEqual(genericKeystrokes(s, { kind: "cancel" }), [ESC]);
	assert.throws(() => genericKeystrokes(s, { kind: "options", indices: [3] }), UnsupportedAnswerError);
	assert.throws(() => genericKeystrokes(s, { kind: "options", indices: [0, 1] }), UnsupportedAnswerError);
	assert.throws(() => genericKeystrokes(s, { kind: "yes" }), UnsupportedAnswerError);
	assert.throws(() => genericKeystrokes(s, { kind: "freetext", text: "x" }), UnsupportedAnswerError);
});
test("input: typed characters then Enter, sanitised; Esc cancels", () => {
	const i = { kind: "input", optionCount: 0 } as const;
	assert.deepEqual(genericKeystrokes(i, { kind: "freetext", text: "hi\nyou" }), ["h", "i", " ", "y", "o", "u", E]);
	assert.deepEqual(genericKeystrokes(i, { kind: "cancel" }), [ESC]);
	assert.throws(() => genericKeystrokes(i, { kind: "freetext", text: "😀" }), UnsupportedAnswerError);
	assert.throws(() => genericKeystrokes(i, { kind: "yes" }), UnsupportedAnswerError);
});
