import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSay, splitWords } from "../commands.ts";

test("bare /say reads the last reply and plays it", () => {
	assert.deepEqual(parseSay(""), { kind: "read", file: undefined, wav: undefined, play: true });
	assert.deepEqual(parseSay("   "), { kind: "read", file: undefined, wav: undefined, play: true });
});

test("/say <file>; quotes keep spaces", () => {
	assert.deepEqual(parseSay("notes.md"), { kind: "read", file: "notes.md", wav: undefined, play: true });
	assert.deepEqual(parseSay('"my notes/a b.txt"'), { kind: "read", file: "my notes/a b.txt", wav: undefined, play: true });
	assert.deepEqual(splitWords(`a 'b c' "d e"`), ["a", "b c", "d e"]);
});

test("--wav renders silently unless --play; works with or without a file", () => {
	assert.deepEqual(parseSay("--wav out.wav"), { kind: "read", file: undefined, wav: "out.wav", play: false });
	assert.deepEqual(parseSay("book.txt --wav out.wav"), { kind: "read", file: "book.txt", wav: "out.wav", play: false });
	assert.deepEqual(parseSay("--wav out.wav --play book.txt"), { kind: "read", file: "book.txt", wav: "out.wav", play: true });
});

test("stop", () => {
	assert.deepEqual(parseSay("stop"), { kind: "stop" });
	assert.deepEqual(parseSay("  STOP "), { kind: "stop" });
});

test("bad input is explained, never guessed", () => {
	for (const bad of ["--wav", "--wav --play", "a b", "--play", "--wat", "--wav a.wav --wav b.wav", "stop now"]) {
		assert.equal(parseSay(bad).kind, "invalid", bad);
	}
	assert.match((parseSay("a b") as { message: string }).message, /more than one file/);
});
