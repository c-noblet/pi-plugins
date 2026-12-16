/**
 * Manual check of the desktop Speaker (Supertonic TTS -> system player). No pi, no mic.
 *
 *   node scripts/speak-check.ts                         # speaks one sentence per language (en, fr, de, ja)
 *   node scripts/speak-check.ts "Hello there. Second sentence." --lang en --voice 6 --speed 1
 *   node scripts/speak-check.ts --voices                # same sentence with each of the 10 voices (listen, pick one)
 *   node scripts/speak-check.ts --cancel-after 1500     # cancels after 1.5 s and reports the stop latency
 *
 * Options: --lang en|fr|de|ja  --voice 0-9  --speed 0.5-2  --steps N  --player paplay|pw-play|aplay|ffplay
 * Prints events with timestamps, first-audio latency, RTF and peak RSS. Honours HANDSFREE_PLAYER and, because
 * the players are normal PipeWire/Pulse clients, PIPEWIRE_NODE / PULSE_SINK to pick an output (e.g. a null sink).
 */
import { performance } from "node:perf_hooks";
import { detectPlayer } from "../adapters/desktop/player.ts";
import { createTtsSpeaker, formatSpeakerStats } from "../adapters/desktop/speaker.ts";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { defaultTtsDir } from "../adapters/desktop/tts-model.ts";
import { splitText, toSpeakChunks } from "../core/speech/chunker.ts";
import { detectLanguage } from "../core/speech/language.ts";
import { systemClock, type SpeakChunk } from "../core/types.ts";

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => {
	const i = args.indexOf(`--${n}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith("--") && !(args[i - 1]?.startsWith("--") && args[i - 1] !== "--voices"));
const SAMPLES: Record<string, string> = {
	en: "Hello, I am your pi assistant. I renamed the helper and all tests pass.",
	fr: "Bonjour, je suis ton assistant pi. J'ai renommé la fonction et tous les tests passent.",
	de: "Hallo, ich bin dein pi-Assistent. Ich habe die Funktion umbenannt und alle Tests bestehen.",
	ja: "こんにちは、パイアシスタントです。関数の名前を変更し、すべてのテストが通りました。",
};

let voice = flag("voice") === undefined ? undefined : Number(flag("voice"));
const speed = Number(flag("speed") ?? 1);
const steps = Number(flag("steps") ?? 8);
const cancelAfter = flag("cancel-after") === undefined ? undefined : Number(flag("cancel-after"));
const speaker = createTtsSpeaker({
	providers: [createSupertonicProvider({ dir: defaultTtsDir(), numThreads: () => 4, numSteps: () => steps })],
	clock: systemClock,
	detectPlayer: () => detectPlayer({ forced: flag("player") ?? (process.env.HANDSFREE_PLAYER || undefined) }),
	voice: () => voice,
	speed: () => speed,
});
const t0 = performance.now();
const ts = (): string => `${((performance.now() - t0) / 1000).toFixed(2)}s`;
let jobSeq = 0;
const speakChunks = (text: string, lang: string): SpeakChunk[] => toSpeakChunks(splitText(text, lang), lang);

function run(chunks: SpeakChunk[], label: string): Promise<void> {
	const id = ++jobSeq;
	console.log(`\n== ${label}: ${chunks.length} chunk(s)`);
	return new Promise((resolve) => {
		const t1 = performance.now();
		const off = speaker.subscribe((e) => {
			if (e.jobId !== id) return;
			console.log(`  ${ts()} ${e.type}${e.type === "chunk-done" ? ` #${e.index}` : ""}${e.type === "error" ? `: ${e.message}` : ""}`);
			if (e.type === "finished" || e.type === "error") {
				off();
				console.log(`  wall ${((performance.now() - t1) / 1000).toFixed(2)}s`);
				resolve();
			}
		});
		speaker.speak({ id, chunks });
		if (cancelAfter !== undefined) {
			setTimeout(() => {
				const c0 = performance.now();
				speaker.cancel();
				console.log(`  ${ts()} cancel() returned in ${(performance.now() - c0).toFixed(1)} ms`);
				off();
				resolve();
			}, cancelAfter);
		}
	});
}

if (args.includes("--voices")) {
	const text = positional[0] ?? SAMPLES.en!;
	for (let v = 0; v < 10; v++) {
		voice = v;
		await run(toSpeakChunks(splitText(`Voice number ${v}. ${text}`, "en"), "en"), `voice ${v}`);
	}
} else if (positional.length > 0) {
	const text = positional.join(" ");
	await run(speakChunks(text, flag("lang") ?? detectLanguage(text)), "text");
} else {
	for (const [lang, text] of Object.entries(SAMPLES)) await run(speakChunks(text, lang), lang);
}
if (cancelAfter !== undefined) await new Promise((r) => setTimeout(r, 1500)); // let the aborted synthesis wind down
console.log(`\n${formatSpeakerStats(speaker.stats())}`);
process.exit(0);
