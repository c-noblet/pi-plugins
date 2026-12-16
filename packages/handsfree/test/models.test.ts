import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSttDir, findWhisperModel, ModelMissingError, requireWhisperModel } from "../adapters/desktop/models.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hf-models-"));
const touch = (dir: string, ...names: string[]) => names.forEach((n) => writeFileSync(join(dir, n), ""));

test("default dir is ~/.pi/models/whisper-base (shared with rpiv-voice)", () => {
	assert.equal(defaultSttDir("/h"), "/h/.pi/models/whisper-base");
});

test("finds a complete int8 set", () => {
	const d = tmp();
	touch(d, "base-encoder.int8.onnx", "base-decoder.int8.onnx", "base-tokens.txt");
	const m = findWhisperModel(d)!;
	assert.equal(m.encoderPath, join(d, "base-encoder.int8.onnx"));
	assert.equal(m.tokensPath, join(d, "base-tokens.txt"));
});

test("missing dir / incomplete set -> undefined, require throws one clear message", () => {
	assert.equal(findWhisperModel(join(tmp(), "nope")), undefined);
	const d = tmp();
	touch(d, "base-encoder.int8.onnx", "base-tokens.txt"); // decoder missing
	assert.equal(findWhisperModel(d), undefined);
	assert.throws(() => requireWhisperModel(d), (e: Error) => e instanceof ModelMissingError && /\/handsfree download/.test(e.message) && e.message.includes(d));
});

test("nested empty dir is not a model", () => {
	const d = tmp();
	mkdirSync(join(d, "x"));
	assert.equal(findWhisperModel(d), undefined);
});
