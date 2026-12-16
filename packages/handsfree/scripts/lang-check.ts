/**
 * Language-router check (ticket 09): speaks / verifies one sentence per language through the REAL router + Supertonic.
 *
 *   node scripts/lang-check.ts                 # LISTEN: one sentence per en/fr/de/ja with the configured voice of each language
 *   node scripts/lang-check.ts --voices fr ja  # LISTEN: every voice 0-9 for the listed languages (announced "Voice N."): pick defaults,
 *                                              #   then /handsfree voice fr <id>, /handsfree voice ja <id>
 *   node scripts/lang-check.ts --mixed         # LISTEN: a French reply with an English sentence and English code identifiers (per-language segments)
 *   node scripts/lang-check.ts --verify        # NO playback: synthesize each language to memory; prints duration, RMS, non-silent share,
 *                                              #   and a Whisper round-trip (language + text). Exit 1 if a language is silent/too short.
 *                                              #   --out <dir> also writes <lang>.wav files.
 * Options: --steps N (default 8)  --speed X  --player NAME. Reads (never writes) ~/.config/handsfree/handsfree.json for voices/providers.
 * Honours HANDSFREE_PLAYER; PIPEWIRE_NODE / PULSE_SINK route playback (e.g. to a null sink).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detectPlayer } from "../adapters/desktop/player.ts";
import { createTtsSpeaker, formatSpeakerStats } from "../adapters/desktop/speaker.ts";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { createSttEngine } from "../adapters/desktop/stt-engine.ts";
import { requireWhisperModel, defaultSttDir } from "../adapters/desktop/models.ts";
import { defaultTtsDir } from "../adapters/desktop/tts-model.ts";
import { computeRmsFloat32 } from "../adapters/desktop/pcm.ts";
import { loadConfig, routerSettings } from "../config.ts";
import { createSpeechPlanner } from "../core/speech/planner.ts";
import { SUPPORTED_LANGUAGES } from "../core/speech/language.ts";
import { selectProvider, voiceFor, type RouterSettings } from "../core/speech/router.ts";
import { systemClock, type SpeakChunk, type TtsProvider } from "../core/types.ts";

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => {
	const i = args.indexOf(`--${n}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const SAMPLES: Record<string, string> = {
	en: "Hello, I am your pi assistant. I renamed the helper and all tests pass.",
	fr: "Bonjour, je suis ton assistant pi. J'ai renommé la fonction et tous les tests passent.",
	de: "Hallo, ich bin dein pi-Assistent. Ich habe die Funktion umbenannt und alle Tests bestehen.",
	ja: "こんにちは、パイアシスタントです。関数の名前を変更し、すべてのテストが通りました。",
};
const MIXED =
	"J'ai corrigé la fonction parseConfig dans le fichier handsfree.json. The error was: this value is not a function. Les tests passent maintenant.";

const loaded = loadConfig();
if (loaded.warning) console.log(loaded.warning);
let settings: RouterSettings = routerSettings(loaded.config);
const steps = Number(flag("steps") ?? loaded.config.numSteps);
const speed = Number(flag("speed") ?? loaded.config.speed);
const providers: TtsProvider[] = [createSupertonicProvider({ dir: loaded.config.models.ttsDir ?? defaultTtsDir(), numThreads: () => loaded.config.numThreads, numSteps: () => steps })];
const plan = (text: string): SpeakChunk[] => createSpeechPlanner({ languageSetting: () => "auto", defaultLanguage: "en" })(text, "full", "en");
const describeChunks = (chunks: SpeakChunk[]): string =>
	chunks.map((c) => `[${c.language}, voice ${voiceFor(c.language, selectProvider(providers, c.language, settings.providers[c.language])?.name, settings)}] ${c.text}`).join("\n    ");

if (args.includes("--verify")) {
	const outDir = flag("out");
	if (outDir) mkdirSync(outDir, { recursive: true });
	const stt = await createSttEngine({ ...(() => { const m = requireWhisperModel(defaultSttDir()); return { encoderPath: m.encoderPath, decoderPath: m.decoderPath, tokensPath: m.tokensPath }; })(), numThreads: 4 });
	let failed = false;
	for (const lang of SUPPORTED_LANGUAGES) {
		const chunks = plan(SAMPLES[lang]!);
		const routedLang = chunks[0]?.language;
		const parts: Float32Array[] = [];
		let rate = 0;
		const t0 = performance.now();
		for (const chunk of chunks) {
			const p = selectProvider(providers, chunk.language, settings.providers[chunk.language]);
			if (!p || !p.isReady()) throw new Error(p?.notReadyMessage() ?? `no provider for ${chunk.language}`);
			await p.synthesize({ text: chunk.text, language: chunk.language, voice: voiceFor(chunk.language, p.name, settings), speed }, (pcm) => (parts.push(pcm.samples), (rate = pcm.sampleRate)), new AbortController().signal);
		}
		const n = parts.reduce((a, b) => a + b.length, 0);
		const all = new Float32Array(n);
		let o = 0;
		for (const p of parts) (all.set(p, o), (o += p.length));
		const secs = n / rate;
		const frame = Math.round(rate * 0.02);
		let active = 0;
		let frames = 0;
		let peak = 0;
		for (let i = 0; i + frame <= n; i += frame, frames++) if (computeRmsFloat32(all.subarray(i, i + frame)) > 0.01) active++;
		for (const v of all) peak = Math.max(peak, Math.abs(v));
		const rt = await stt.recognize(all, rate);
		const ok = routedLang === lang && secs > 1 && peak > 0.05 && active / frames > 0.3;
		failed ||= !ok;
		console.log(`${ok ? "OK  " : "FAIL"} ${lang}: routed=${routedLang} ${chunks.length} chunk(s), ${secs.toFixed(2)} s audio in ${((performance.now() - t0) / 1000).toFixed(2)} s, RMS ${computeRmsFloat32(all).toFixed(3)}, peak ${peak.toFixed(2)}, non-silent ${(100 * active / frames).toFixed(0)} %`);
		console.log(`     whisper: lang=${rt.language} "${rt.text}"`);
		if (outDir) writeFileSync(join(outDir, `${lang}.wav`), wav(all, rate));
	}
	process.exit(failed ? 1 : 0);
}

function wav(samples: Float32Array, rate: number): Buffer {
	const b = Buffer.alloc(44 + samples.length * 2);
	b.write("RIFF", 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write("WAVEfmt ", 8);
	b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
	b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(samples.length * 2, 40);
	samples.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
	return b;
}

const speaker = createTtsSpeaker({
	providers,
	preferredProvider: (l) => settings.providers[l],
	clock: systemClock,
	detectPlayer: () => detectPlayer({ forced: flag("player") ?? (process.env.HANDSFREE_PLAYER || undefined) }),
	voice: (l, p) => voiceFor(l, p, settings),
	speed: () => speed,
});
let id = 0;
async function say(chunks: SpeakChunk[], label: string): Promise<void> {
	console.log(`== ${label}\n    ${describeChunks(chunks)}`);
	const job = ++id;
	await new Promise<void>((resolve) => {
		const off = speaker.subscribe((e) => {
			if (e.jobId !== job) return;
			if (e.type === "error") console.log(`  error: ${e.message}`);
			if (e.type === "finished" || e.type === "error") (off(), resolve());
		});
		speaker.speak({ id: job, chunks });
	});
}

const vi = args.indexOf("--voices");
if (vi >= 0) {
	const langs = args.slice(vi + 1).filter((a) => (SUPPORTED_LANGUAGES as readonly string[]).includes(a));
	for (const lang of langs.length ? langs : ["fr", "ja"]) {
		for (let v = 0; v < 10; v++) {
			settings = { ...settings, voices: { ...settings.voices, [lang]: v } };
			const text = lang === "ja" ? `ボイス、${v}番。${SAMPLES.ja}` : `${{ en: "Voice", fr: "Voix", de: "Stimme" }[lang]} ${v}. ${SAMPLES[lang]}`;
			await say(plan(text), `${lang} voice ${v}  (keep it with: /handsfree voice ${lang} ${v})`);
		}
	}
} else if (args.includes("--mixed")) {
	await say(plan(MIXED), "mixed reply");
} else {
	for (const lang of SUPPORTED_LANGUAGES) await say(plan(SAMPLES[lang]!), lang);
}
console.log(`\n${formatSpeakerStats(speaker.stats())}`);
process.exit(0);
