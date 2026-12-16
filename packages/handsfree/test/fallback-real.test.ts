import { test } from "node:test";
import assert from "node:assert/strict";
import { VOICE_PACKS, createVoicePackProvider, defaultPackDir, findPackModel } from "../adapters/desktop/sherpa-voices.ts";

// Real engines; each auto-skips when its model is not installed in ~/.pi/models (never downloads: `node scripts/fallback-check.ts --download`).
const TEXT: Record<string, string> = { fr: "Bonjour, ça va bien.", de: "Hallo, wie geht es dir?", ja: "こんにちは、元気ですか。" };
const RATE: Record<string, number> = { "piper-fr": 22050, "piper-de": 22050, "kokoro-ja": 24000 };

for (const pack of VOICE_PACKS) {
	const skip = findPackModel(pack, defaultPackDir(pack)) ? false : `${pack.name} model not installed`;
	test(`real ${pack.name}: short sentence yields audible audio at ${RATE[pack.name]} Hz; abort delivers nothing more`, { skip }, async () => {
		const p = createVoicePackProvider({ pack, dir: () => defaultPackDir(pack), numThreads: () => 4 });
		const lang = pack.languages[0]!;
		let samples = 0;
		let rate = 0;
		let peak = 0;
		const r = await p.synthesize({ text: TEXT[lang]!, language: lang, voice: undefined, speed: 1 }, (c) => {
			samples += c.samples.length;
			rate = c.sampleRate;
			for (const v of c.samples) peak = Math.max(peak, Math.abs(v));
		}, new AbortController().signal);
		assert.equal(rate, RATE[pack.name]);
		assert.ok(r.audioSeconds > 0.8 && r.audioSeconds < 6, `audio ${r.audioSeconds}s`);
		assert.equal(samples, Math.round(r.audioSeconds * rate));
		assert.ok(peak > 0.05, `peak ${peak}`);
		const ac = new AbortController();
		ac.abort();
		const r2 = await p.synthesize({ text: "Never spoken.", language: lang, voice: undefined, speed: 1 }, () => assert.fail("no audio after abort"), ac.signal);
		assert.equal(r2.audioSeconds, 0);
	});
}
