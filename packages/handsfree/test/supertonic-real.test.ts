import { test } from "node:test";
import assert from "node:assert/strict";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { defaultTtsDir, findSupertonicModel } from "../adapters/desktop/tts-model.ts";

// Real engine; auto-skipped when the model is not installed (no audio device needed).
const skip = findSupertonicModel(defaultTtsDir()) ? false : "Supertonic model not installed";

test("real Supertonic: short sentence yields 44.1 kHz audio; abort delivers nothing more", { skip }, async () => {
	const p = createSupertonicProvider({ dir: defaultTtsDir(), numThreads: () => 4, numSteps: () => 8 });
	let samples = 0;
	let rate = 0;
	const r = await p.synthesize({ text: "Hello there.", language: "en", voice: 6, speed: 1 }, (c) => ((samples += c.samples.length), (rate = c.sampleRate)), new AbortController().signal);
	assert.equal(rate, 44100);
	assert.ok(r.audioSeconds > 0.8 && r.audioSeconds < 4, `audio ${r.audioSeconds}s`);
	assert.equal(samples, Math.round(r.audioSeconds * 44100));
	const ac = new AbortController();
	ac.abort();
	const r2 = await p.synthesize({ text: "Never spoken.", language: "en", voice: 6, speed: 1 }, () => assert.fail("no audio after abort"), ac.signal);
	assert.equal(r2.audioSeconds, 0);
});
