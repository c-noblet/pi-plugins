/** Parser + describer support for generic ctx.ui prompts (select without free text, input). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePromptAnswer } from "../core/answer/parse.ts";
import { createAnswerSession } from "../core/answer/session.ts";
import type { PromptDescriptor } from "../core/types.ts";

const select = (over: Partial<PromptDescriptor> = {}): PromptDescriptor => ({
	id: "p", kind: "question", freeText: false, text: "Pick one", options: [{ label: "Alpha" }, { label: "Beta" }], ...over,
});
const input = (over: Partial<PromptDescriptor> = {}): PromptDescriptor => ({ id: "i", kind: "input", text: "Name of the branch?", options: [], ...over });

test("select without free text: 'something else: x' is not a free-text answer", () => {
	const r = parsePromptAnswer("something else: gamma", select());
	assert.notEqual(r.outcome === "parsed" && r.answer.kind, "freetext");
});
test("a question with free text enabled still takes free text (ask_user_question unchanged)", () => {
	const r = parsePromptAnswer("something else: gamma", select({ freeText: undefined }));
	assert.equal(r.outcome === "parsed" && r.answer.kind, "freetext");
});

test("input: the utterance is the answer", () => {
	const r = parsePromptAnswer("feature slash login fix", input());
	assert.ok(r.outcome === "parsed");
	assert.deepEqual(r.answer, { kind: "freetext", text: "feature slash login fix" });
	assert.equal(r.destructive, false);
});
test("input: a bare cancel cancels, a bare repeat is unrecognized (re-ask)", () => {
	assert.equal(parsePromptAnswer("cancel", input()).outcome, "cancel");
	assert.equal(parsePromptAnswer("repeat", input()).outcome, "unrecognized");
	assert.equal(parsePromptAnswer("", input()).outcome, "unrecognized");
});
test("input: yes/no words are ordinary text", () => {
	const r = parsePromptAnswer("yes", input());
	assert.ok(r.outcome === "parsed" && r.answer.kind === "freetext");
});

const say = (p: PromptDescriptor, lang = "en"): string =>
	createAnswerSession().describePrompt(p, { confirming: false, language: lang }).map((c) => c.text).join(" ");

test("describer: select without free text does not offer 'something else'", () => {
	assert.doesNotMatch(say(select()), /something else/i);
	assert.match(say(select()), /Option 2: Beta/);
	assert.match(say(select({ freeText: undefined })), /something else/i);
});
test("describer: input prompts ask for the answer to be spoken, en/fr/de/ja", () => {
	assert.match(say(input()), /Name of the branch\?.*Say your answer/s);
	assert.doesNotMatch(say(input()), /yes or no/i);
	assert.match(say(input(), "fr"), /Dites votre réponse/);
	assert.match(say(input(), "de"), /Sagen Sie Ihre Antwort/);
	assert.match(say(input(), "ja"), /答えを言ってください/);
});
