import { test } from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SILENCE_MS, splitSentences, splitText, toSpeakChunks } from "../core/speech/chunker.ts";

test("splitSentences en/fr/de/ja", () => {
	assert.deepEqual(splitSentences("One. Two! Three?", "en"), ["One.", "Two!", "Three?"]);
	assert.deepEqual(splitSentences("Un. Deux ? Trois.", "fr"), ["Un.", "Deux ?", "Trois."]);
	assert.deepEqual(splitSentences("Eins. Zwei.", "de"), ["Eins.", "Zwei."]);
	assert.deepEqual(splitSentences("一つ目。二つ目！三つ目？", "ja"), ["一つ目。", "二つ目！", "三つ目？"]);
	assert.deepEqual(splitSentences("  ", "en"), []);
});

test("first chunk is the first sentence; the rest merge up to 300", () => {
	const s = (n: number) => `W${"w".repeat(n - 1)}.`; // capitalised: ICU does not break before lowercase
	const chunks = splitText(`${s(50)} ${s(100)} ${s(100)} ${s(100)}`, "en");
	assert.equal(chunks[0], s(50));
	assert.equal(chunks.length, 3);
	assert.ok(chunks.every((c) => c.length <= 300));
});

test("never splits mid-sentence when it fits", () => {
	const text = "Alpha beta gamma. Delta epsilon zeta. Eta theta iota.";
	const chunks = splitText(text, "en");
	assert.deepEqual(chunks, ["Alpha beta gamma.", "Delta epsilon zeta. Eta theta iota."]);
});

test("a sentence over the limit is split at clauses, then words, and each piece fits", () => {
	const clause = "this is a clause of some length";
	const long = `${Array.from({ length: 20 }, () => clause).join(", ")}.`;
	const chunks = splitText(long, "en");
	assert.ok(chunks.length > 1);
	assert.ok(chunks.every((c) => c.length <= 300));
	const noSpace = `${"x".repeat(700)}.`;
	const hard = splitText(noSpace, "en");
	assert.ok(hard.every((c) => c.length <= 300));
	assert.equal(hard.join("").replace(/\s/g, ""), noSpace);
});

test("ja: limit 120, no spaces, joined without separator", () => {
	const sentence = `${"あ".repeat(50)}。`;
	const chunks = splitText(sentence.repeat(6), "ja");
	assert.equal(chunks[0], sentence);
	assert.ok(chunks.every((c) => c.length <= 120));
	assert.equal(chunks.join(""), sentence.repeat(6));
	assert.ok(!chunks.some((c) => c.includes(" ")));
	const huge = splitText("い".repeat(300), "ja");
	assert.deepEqual(huge.map((c) => c.length), [120, 120, 60]);
});

test("empty and whitespace input give no chunks", () => {
	assert.deepEqual(splitText("", "en"), []);
	assert.deepEqual(splitText(" \n ", "ja"), []);
});

test("toSpeakChunks marks 0.3 s silence after all but the last chunk", () => {
	const c = toSpeakChunks(["a.", "b.", "c."], "en");
	assert.deepEqual(c.map((x) => x.pauseAfterMs), [CHUNK_SILENCE_MS, CHUNK_SILENCE_MS, undefined]);
	assert.equal(CHUNK_SILENCE_MS, 300);
	assert.deepEqual(toSpeakChunks(["a."], "en"), [{ text: "a.", language: "en" }]);
	assert.deepEqual(toSpeakChunks(["a.", "b."], "en", 0), [{ text: "a.", language: "en" }, { text: "b.", language: "en" }]);
});
