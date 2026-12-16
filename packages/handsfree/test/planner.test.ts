import { test } from "node:test";
import assert from "node:assert/strict";
import { createSpeechPlanner } from "../core/speech/planner.ts";

const reply = "I renamed the helper and updated the callers. All tests pass.\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nSee ~/x/y.ts for details.";

test("summary: leading prose + code elision; first chunk is the first sentence", () => {
	const plan = createSpeechPlanner()(reply, "summary", "en");
	assert.deepEqual(plan, [
		{ text: "I renamed the helper and updated the callers.", language: "en", pauseAfterMs: 300 },
		{ text: "All tests pass. See for details. And 2 more lines of code.", language: "en" },
	]);
});

test("full: all cleaned prose, chunked with silence markers, no elision", () => {
	const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
	const plan = createSpeechPlanner()(long, "full", "en");
	assert.ok(plan.length > 1);
	assert.equal(plan[0]!.text, "Sentence number 0 is here.");
	assert.ok(plan.every((c) => c.text.length <= 300));
	assert.deepEqual(plan.map((c) => c.pauseAfterMs !== undefined), plan.map((_, i) => i < plan.length - 1));
});

test("off and empty-after-clean give an empty plan", () => {
	const p = createSpeechPlanner();
	assert.deepEqual(p(reply, "off", "en"), []);
	assert.deepEqual(p("```\nonly code\n```\n\nhttps://x.y", "summary", "en"), []);
	assert.deepEqual(p("```\nonly code\n```", "full", "en"), []);
});

test("language comes from the text, then the user language, then default; fixed setting wins", () => {
	const p = createSpeechPlanner({ defaultLanguage: "de" });
	assert.equal(p("J'ai corrigé le bogue et les tests passent.", "summary", "en")[0]!.language, "fr");
	assert.equal(p("OK.", "summary", "ja")[0]!.language, "ja");
	assert.equal(p("OK.", "summary", "xx")[0]!.language, "de");
	const fixed = createSpeechPlanner({ languageSetting: () => "ja" });
	assert.equal(fixed("Hello there, this is English.", "summary", "en")[0]!.language, "ja");
});

test("ja summary: sentences joined without spaces", () => {
	const plan = createSpeechPlanner()("修正しました。テストも通っています。", "summary", "en");
	assert.deepEqual(plan, [
		{ text: "修正しました。", language: "ja", pauseAfterMs: 300 },
		{ text: "テストも通っています。", language: "ja" },
	]);
});

test("model spoken line wins in summary, is consumed once, ignored in full; falls back to rules when absent", () => {
	let line: string | undefined = "Done, tests pass.";
	const p = createSpeechPlanner({ takeSpokenLine: () => { const l = line; line = undefined; return l; } });
	assert.equal(p(reply, "summary", "en")[0]!.text, "Done, tests pass.");
	assert.match(p(reply, "summary", "en")[0]!.text, /^I renamed/); // consumed -> fallback
	line = "Spoken.";
	assert.match(p(reply, "full", "en")[0]!.text, /^I renamed/);
	assert.equal(line, undefined);
});

test("spoken line speaks even when the reply is only code", () => {
	const p = createSpeechPlanner({ takeSpokenLine: () => "I wrote the script." });
	assert.equal(p("```sh\necho hi\n```", "summary", "en")[0]!.text, "I wrote the script.");
});

// ---- ticket 09: mixed-language replies, whisper tiebreaker
test("mixed reply: per-language chunks in order, pauses between all chunks (also across a language change)", () => {
	const text = "J'ai corrigé le bogue dans le parseur. The error was: this is not a function. Les tests passent maintenant.";
	const plan = createSpeechPlanner()(text, "full", "en");
	assert.deepEqual(plan.map((c) => c.language), ["fr", "en", "fr"]);
	assert.deepEqual(plan.map((c) => c.pauseAfterMs), [300, 300, undefined]);
	assert.equal(plan.map((c) => c.text).join(" "), text);
});

test("mixed reply in summary mode is split too; elision phrase stays in the main language", () => {
	const text = "Ich habe die Funktion umbenannt und alle Tests laufen durch. The build is green and the lint is clean now.\n```ts\nconst a = 1;\n```";
	const plan = createSpeechPlanner()(text, "summary", "de");
	assert.deepEqual(plan.map((c) => c.language).slice(0, 2), ["de", "en"]);
	assert.equal(plan.at(-1)!.pauseAfterMs, undefined);
});

test("a French sentence with English code identifiers is one French chunk", () => {
	const plan = createSpeechPlanner()("La fonction parseConfig appelle readFileSync pour lire le fichier de configuration.", "full", "en");
	assert.deepEqual(plan.map((c) => c.language), ["fr"]);
});

test("a forced language never splits", () => {
	const text = "J'ai corrigé le bogue dans le parseur. The error was: this is not a function.";
	const plan = createSpeechPlanner({ languageSetting: () => "de" })(text, "full", "en");
	assert.deepEqual([...new Set(plan.map((c) => c.language))], ["de"]);
});

test("short / numeric / code-only replies take the whisper language of the user's last utterance", () => {
	const p = createSpeechPlanner({ defaultLanguage: "en" });
	assert.equal(p("42", "full", "ja")[0]!.language, "ja");
	assert.equal(p("Terminé.", "full", "de")[0]!.language, "fr"); // accent beats the tiebreaker
	assert.equal(p("OK, done.", "full", "fr")[0]!.language, "fr");
});
