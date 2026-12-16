import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSpokenLine, SPOKEN_INSTRUCTION } from "../core/speech/spoken-line.ts";

test("extracts the block and strips it from the text", () => {
	const r = extractSpokenLine("Long reply.\n\n```ts\nx\n```\n\n<spoken>I fixed it.</spoken>\n");
	assert.equal(r.line, "I fixed it.");
	assert.equal(r.text, "Long reply.\n\n```ts\nx\n```");
});

test("no block: text untouched, no line", () => {
	assert.deepEqual(extractSpokenLine("Just text. "), { text: "Just text. ", line: undefined });
});

test("last block wins, all are stripped; multi-line collapses to one line", () => {
	const r = extractSpokenLine("a <spoken>first</spoken> b <SPOKEN>second\nline  two</SPOKEN>");
	assert.equal(r.line, "second line two");
	assert.equal(r.text, "a  b");
});

test("line is sanitized like prose (markup, paths, emoji) and empty becomes undefined", () => {
	assert.equal(extractSpokenLine("x <spoken>**Done** ✅ see ~/a/b.ts</spoken>").line, "Done see");
	const empty = extractSpokenLine("x <spoken>`code` https://a.b</spoken>");
	assert.equal(empty.line, undefined);
	assert.equal(empty.text, "x");
});

test("unclosed tag is left alone", () => {
	assert.equal(extractSpokenLine("x <spoken>never closed").line, undefined);
});

test("instruction is short and names the tag", () => {
	assert.match(SPOKEN_INSTRUCTION, /<spoken>/);
	assert.ok(SPOKEN_INSTRUCTION.length < 400);
});
