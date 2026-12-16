import { test } from "node:test";
import assert from "node:assert/strict";
import { elisionPhrase, preferSpokenLine, ruleBasedSummarizer } from "../core/speech/summarizer.ts";

const sum = ruleBasedSummarizer({ maxChars: 100, maxSentences: 3 });
const base = { codeLines: 0, language: "en" };

test("takes leading sentences within the budget and ends on a sentence boundary", () => {
	const prose = "First sentence here. Second sentence here. Third sentence is quite long and goes well past the budget of one hundred characters. Fourth.";
	assert.equal(sum({ ...base, prose }), "First sentence here. Second sentence here.");
});

test("max sentence count", () => {
	const s = ruleBasedSummarizer({ maxChars: 1000, maxSentences: 2 });
	assert.equal(s({ ...base, prose: "One. Two. Three." }), "One. Two.");
});

test("spans paragraphs; always speaks at least the first sentence, clipped if it alone is too long", () => {
	assert.equal(sum({ ...base, prose: "Para one.\n\nPara two." }), "Para one. Para two.");
	const long = `${"word ".repeat(60)}end.`;
	const out = sum({ ...base, prose: long });
	assert.ok(out.length <= 101 && out.endsWith("."), out);
});

test("empty prose gives empty summary (no elision on its own)", () => {
	assert.equal(sum({ ...base, prose: "", codeLines: 12 }), "");
});

test("elision phrase appended and localized en/fr/de/ja", () => {
	assert.equal(elisionPhrase(0, "en"), "");
	assert.equal(elisionPhrase(12, "en"), "And 12 more lines of code.");
	assert.equal(elisionPhrase(1, "en"), "And one more line of code.");
	assert.equal(elisionPhrase(12, "fr"), "Et 12 lignes de code de plus.");
	assert.equal(elisionPhrase(12, "de"), "Und 12 weitere Zeilen Code.");
	assert.equal(elisionPhrase(12, "ja"), "ほかにコードが12行あります。");
	assert.equal(elisionPhrase(3, "xx"), "And 3 more lines of code.");
	assert.equal(sum({ ...base, prose: "Fixed it.", codeLines: 4 }), "Fixed it. And 4 more lines of code.");
	assert.equal(sum({ prose: "直しました。", codeLines: 4, language: "ja" }), "直しました。ほかにコードが4行あります。");
});

test("ja budget works without spaces", () => {
	const s = ruleBasedSummarizer({ maxChars: 30, maxSentences: 5 });
	const prose = `${"あ".repeat(14)}。${"い".repeat(14)}。${"う".repeat(14)}。`;
	assert.equal(s({ prose, codeLines: 0, language: "ja" }), `${"あ".repeat(14)}。${"い".repeat(14)}。`);
});

test("preferSpokenLine uses the model line, falls back to rules when missing/blank", () => {
	const s = preferSpokenLine(sum);
	assert.equal(s({ ...base, prose: "Rules text.", spokenLine: "Model line." }), "Model line.");
	assert.equal(s({ ...base, prose: "Rules text.", spokenLine: "  " }), "Rules text.");
	assert.equal(s({ ...base, prose: "Rules text." }), "Rules text.");
});
