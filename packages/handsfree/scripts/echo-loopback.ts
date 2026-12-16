/**
 * Echo-gate loopback check (SPEAKERS + MIC, run by a human who then stays silent).
 *
 *   node scripts/echo-loopback.ts [--replies 20] [--tail 400] [--listen-ms 3500] [--interrupts 5] [--control]
 *
 * Runs the REAL controller with the real Speaker (plays on the default output) and the real Listener (default mic,
 * real Whisper). Each round: a spoken reply (en/fr/de/ja rotating); the instant playback ends the script presses
 * the PTT key (the worst case: mic requested while the room still rings); the mic opens after the echo tail and
 * stays open `--listen-ms` while you keep quiet; ANY non-empty transcript is a self-transcript = failure.
 * Pass criterion: 0 self-transcripts over all replies. Exit code 1 otherwise.
 *
 * `--interrupts N` first presses the key N times DURING playback and reports press -> listener.start() and
 * press -> first mic data (real mic latency). `--control` instead opens the mic raw WHILE playing (no gate) for
 * a few replies to show what the gate prevents (expected to produce self-transcripts; informational only).
 * Does not touch pi or ~/.config/handsfree. Needs the Whisper + Supertonic models (never downloads).
 */
import { createDesktopAdapters, createInertSurface } from "../adapters/desktop/index.ts";
import { defaultConfig, routerSettings } from "../config.ts";
import { createController } from "../core/controller.ts";
import { splitText, toSpeakChunks } from "../core/speech/chunker.ts";
import { detectLanguage } from "../core/speech/language.ts";
import { systemClock, type TriggerEvent } from "../core/types.ts";

const args = process.argv.slice(2);
const num = (n: string, d: number): number => {
	const i = args.indexOf(`--${n}`);
	return i >= 0 ? Number(args[i + 1]) : d;
};
const replies = num("replies", 20);
const tailMs = num("tail", 400);
const listenMs = num("listen-ms", 3500);
const interrupts = num("interrupts", 5);
const control = args.includes("--control");

const REPLIES = [
	"I renamed the helper function and all of the tests pass. Nothing else needed to change.",
	"J'ai renommé la fonction et tous les tests passent. Veux-tu que je regarde aussi la documentation ?",
	"Ich habe die Funktion umbenannt und alle Tests bestehen. Die Dokumentation muss nicht geändert werden.",
	"関数の名前を変更し、すべてのテストが通りました。ドキュメントの変更は必要ありません。",
	"The build finished in forty seconds. I found two warnings and fixed both of them.",
	"Le fichier de configuration est valide. J'ai ajouté la clé manquante et relancé les tests.",
];

const handlers = new Set<(e: TriggerEvent) => void>();
const trigger = { subscribe: (h: (e: TriggerEvent) => void) => (handlers.add(h), () => handlers.delete(h)) };
const press = (): void => handlers.forEach((h) => h({ type: "press" }));

const cfg = defaultConfig();
const d = createDesktopAdapters({
	clock: systemClock,
	getKey: () => "f9",
	getKeyLib: () => undefined,
	cancellable: () => false,
	language: () => "auto",
	numThreads: 4,
	routing: () => routerSettings(cfg),
	speed: () => 1,
	numSteps: () => 8,
});
const t0 = Date.now();
const stamp = (m: string): void => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const selfTranscripts: string[] = [];
const sent: string[] = [];
const controller = createController({
	listener: d.listener,
	speaker: d.speaker,
	trigger,
	surface: createInertSurface(),
	clock: systemClock,
	sink: { send: (t) => void sent.push(t), paste: (t) => void sent.push(t), notify: (m) => stamp(`notify: ${m}`) },
	planSpeech: (text) => {
		const lang = detectLanguage(text);
		return toSpeakChunks(splitText(text, lang), lang);
	},
	echoTailMs: tailMs,
	autoSend: true,
});
let firstMicData: number | undefined;
let transcripts = 0;
d.listener.subscribe((e) => {
	if (e.type === "level") firstMicData ??= Date.now();
	if (e.type === "transcript") {
		transcripts++;
		if (e.transcript.text.trim()) selfTranscripts.push(e.transcript.text);
		stamp(e.transcript.text.trim() ? `!! SELF-TRANSCRIPT: "${e.transcript.text}"` : "  transcript empty (good)");
	}
});

const phaseIs = (...p: string[]): boolean => p.includes(controller.state.phase);
const waitFor = async (pred: () => boolean, ms: number, what: string): Promise<void> => {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error(`timeout waiting for ${what} (phase ${controller.state.phase})`);
		await new Promise((r) => setTimeout(r, 20));
	}
};
const speakReply = async (i: number): Promise<void> => {
	controller.dispatch({ type: "agent-start" });
	controller.dispatch({ type: "agent-end", reply: REPLIES[i % REPLIES.length]! });
	await waitFor(() => phaseIs("speaking"), 5_000, "speaking");
};

async function main(): Promise<void> {
	controller.enable();
	stamp(`tail ${tailMs} ms, ${replies} replies, mic listens ${listenMs} ms each. STAY QUIET. Speakers on, mic armed.`);

	if (control) {
		stamp("CONTROL: raw mic open while the speaker plays (no gate) - self-transcripts are EXPECTED here");
		for (let i = 0; i < 3; i++) {
			await speakReply(i);
			await d.listener.start();
			await waitFor(() => !phaseIs("speaking"), 60_000, "end of speech");
			d.listener.stop();
			await new Promise((r) => setTimeout(r, 4_000));
		}
		stamp(`CONTROL done: ${selfTranscripts.length} self-transcripts of ${transcripts} captures (informational)`);
		return;
	}

	const lat: { start: number; micData: number }[] = [];
	for (let i = 0; i < interrupts; i++) {
		await speakReply(i);
		await new Promise((r) => setTimeout(r, 1_500));
		firstMicData = undefined;
		const p = Date.now();
		press();
		await waitFor(() => firstMicData !== undefined, 5_000, "first mic data");
		const s = controller.interruptStats();
		lat.push({ start: s.lastMs ?? NaN, micData: firstMicData! - p });
		stamp(`interrupt ${i + 1}: press -> listener.start ${s.lastMs} ms, press -> first mic data ${firstMicData! - p} ms`);
		press(); // stop (nothing said)
		await waitFor(() => phaseIs("idle", "sent"), 20_000, "back to idle");
	}
	if (lat.length) {
		const med = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
		stamp(`INTERRUPT median: press -> start ${med(lat.map((l) => l.start))} ms, press -> first mic data ${med(lat.map((l) => l.micData))} ms (n=${lat.length})`);
	}

	for (let i = 0; i < replies; i++) {
		stamp(`reply ${i + 1}/${replies}`);
		await speakReply(i);
		await waitFor(() => !phaseIs("speaking"), 120_000, "end of speech");
		press(); // worst case: PTT right when playback ends
		await waitFor(() => phaseIs("listening"), 2_000, "listening");
		await new Promise((r) => setTimeout(r, listenMs));
		press(); // end the capture
		await waitFor(() => phaseIs("idle", "sent"), 30_000, "back to idle");
	}
	stamp(`RESULT: ${selfTranscripts.length} self-transcripts over ${replies} replies (${transcripts} captures, ${sent.length} messages that would have been sent to pi)`);
	if (selfTranscripts.length > 0) process.exitCode = 1;
}

try {
	await main();
} catch (e) {
	stamp(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
	process.exitCode = 1;
} finally {
	controller.dispose();
	d.dispose();
	setTimeout(() => process.exit(), 100);
}
