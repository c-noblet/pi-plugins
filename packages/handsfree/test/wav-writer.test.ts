import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WavFileExistsError, createWavWriter, wavHeader } from "../adapters/desktop/wav-writer.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "hf-wav-")), "out.wav");

/** Parses a WAV and checks every size field against the real file length. */
function parse(path: string) {
	const b = readFileSync(path);
	assert.equal(b.toString("ascii", 0, 4), "RIFF");
	assert.equal(b.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(b.toString("ascii", 36, 40), "data");
	assert.equal(b.readUInt32LE(4), b.length - 8, "RIFF size matches the file");
	assert.equal(b.readUInt32LE(40), b.length - 44, "data size matches the file");
	return { rate: b.readUInt32LE(24), channels: b.readUInt16LE(22), bits: b.readUInt16LE(34), data: b.subarray(44) };
}

test("header: PCM mono 16 bit at the given rate", () => {
	const h = wavHeader(44100, 1000);
	assert.equal(h.length, 44);
	assert.equal(h.readUInt32LE(24), 44100);
	assert.equal(h.readUInt32LE(28), 88200);
	assert.equal(h.readUInt32LE(40), 1000);
});

test("the file is a valid WAV after every append (valid prefix at any cancel point)", () => {
	const path = tmp();
	const w = createWavWriter(path);
	// changed: the file is now created (exclusively, empty valid WAV) at creation, not at the first audio
	assert.equal(statSync(path).size, 44);
	w.append(Buffer.alloc(200, 1), 8000);
	assert.deepEqual({ ...parse(path), data: undefined }, { rate: 8000, channels: 1, bits: 16, data: undefined });
	w.append(Buffer.alloc(100, 2), 8000);
	const p = parse(path);
	assert.equal(p.data.length, 300);
	assert.equal(p.data[0], 1);
	assert.equal(p.data[299], 2);
	assert.equal(w.dataBytes, 300);
	assert.equal(w.close(), 300);
	assert.equal(w.close(), 300, "closing twice is harmless");
	w.append(Buffer.alloc(10), 8000); // ignored after close
	assert.equal(parse(path).data.length, 300);
	assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a rate change mid-file is refused (one rate per file)", () => {
	const w = createWavWriter(tmp());
	w.append(Buffer.alloc(10), 8000);
	assert.throws(() => w.append(Buffer.alloc(10), 16000), /sample rate changed/);
	w.close();
});

test("an existing file is never overwritten", () => {
	const path = tmp();
	writeFileSync(path, "precious");
	assert.throws(() => createWavWriter(path), (e) => e instanceof WavFileExistsError && /file exists/.test((e as Error).message));
	assert.equal(readFileSync(path, "utf8"), "precious");
});

test("a dangling symlink is not followed (O_EXCL): refused, target not created", () => {
	const dir = mkdtempSync(join(tmpdir(), "hf-wav-"));
	const target = join(dir, "victim");
	const link = join(dir, "out.wav");
	symlinkSync(target, link);
	assert.throws(() => createWavWriter(link), WavFileExistsError);
	assert.deepEqual(readdirSync(dir).sort(), ["out.wav"], "nothing was created through the link");
});
