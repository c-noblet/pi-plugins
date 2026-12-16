import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTtsSpeaker } from "../adapters/desktop/speaker.ts";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { defaultTtsDir, findSupertonicModel } from "../adapters/desktop/tts-model.ts";
import { createWavWriter } from "../adapters/desktop/wav-writer.ts";
import { createLongForm } from "../core/longform.ts";
import { createSpeechPlanner } from "../core/speech/planner.ts";
import { systemClock } from "../core/types.ts";

// Real engine, render-only (play:false): no audio device, no sound. Auto-skipped without the cached model; never downloads.
const skip = findSupertonicModel(defaultTtsDir()) ? false : "Supertonic model not installed";

const TEXT = "The first sentence is short. The second sentence is a little longer than the first one was. A third one follows here. And a fourth to be sure. A fifth sentence closes the paragraph.";

function wavInfo(path: string) {
	const b = readFileSync(path);
	assert.equal(b.toString("ascii", 0, 4), "RIFF");
	assert.equal(b.readUInt32LE(4), b.length - 8);
	assert.equal(b.readUInt32LE(40), b.length - 44);
	return { rate: b.readUInt32LE(24), seconds: (b.length - 44) / 2 / b.readUInt32LE(24) };
}

function rig() {
	const speaker = createTtsSpeaker({
		providers: [createSupertonicProvider({ dir: defaultTtsDir(), numThreads: () => 4, numSteps: () => 8 })],
		clock: systemClock,
		detectPlayer: () => undefined, // proves nothing needs a player when rendering
		voice: () => 6,
		speed: () => 1,
	});
	const notes: string[] = [];
	const lf = createLongForm({ speaker, clock: systemClock, rssMb: () => Math.round(process.memoryUsage.rss() / 1048576), warnRssMb: () => 100_000, notify: (m) => notes.push(m), setProgress: () => {}, openWav: createWavWriter });
	const plan = createSpeechPlanner({ languageSetting: () => "en" });
	return { speaker, lf, notes, chunks: plan(TEXT, "full", "en") };
}

const until = async (cond: () => boolean, ms = 60_000): Promise<void> => {
	const t0 = Date.now();
	while (!cond()) {
		if (Date.now() - t0 > ms) throw new Error("timeout");
		await new Promise((r) => setTimeout(r, 20));
	}
};

test("real engine: a long read renders to a valid WAV (chunk silences included) and reports", { skip }, async () => {
	const r = rig();
	const out = join(mkdtempSync(join(tmpdir(), "hf-lf-")), "read.wav");
	assert.ok(r.chunks.length >= 1);
	assert.deepEqual(r.lf.start({ chunks: r.chunks, wavPath: out, play: false, label: "text" }), { ok: true });
	await until(() => !r.lf.active);
	const info = wavInfo(out);
	assert.equal(info.rate, 44100);
	assert.ok(info.seconds > 5 && info.seconds < 30, `${info.seconds}s`);
	assert.equal(r.lf.last()!.outcome, "finished");
	assert.ok(Math.abs(r.lf.last()!.audioSeconds - info.seconds) < 0.01);
});

test("real engine: cancel after the first chunk leaves a valid, shorter WAV prefix and stops synthesis", { skip }, async () => {
	const r = rig();
	if (r.chunks.length < 2) return; // text too short to split: nothing to cancel between
	const out = join(mkdtempSync(join(tmpdir(), "hf-lf-")), "cut.wav");
	r.lf.start({ chunks: r.chunks, wavPath: out, play: false, label: "text" });
	r.speaker.subscribe((e) => void (e.type === "chunk-done" && e.index === 0 && r.lf.cancel()));
	await until(() => !r.lf.active);
	await new Promise((res) => setTimeout(res, 1500)); // late audio from the running native chunk must not reach the file
	const first = wavInfo(out);
	await new Promise((res) => setTimeout(res, 500));
	assert.equal(wavInfo(out).seconds, first.seconds, "file no longer grows after cancel");
	assert.equal(r.lf.last()!.outcome, "cancelled");
	assert.ok(first.seconds > 0.3);
});
