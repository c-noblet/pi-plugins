/**
 * Long-form soak (ticket 11): renders a long text through the REAL planner + Speaker + Supertonic to a WAV, WITHOUT playback
 * (no audio device, no sound), sampling RSS and event-loop lag; prints RTF, RSS start/peak/end and validates the WAV.
 *
 *   node scripts/longform-soak.ts [--minutes 10] [--lang en|ja] [--out <dir>] [--cancel-after <chunks>]
 *
 * The text is generated (varied sentences) up to roughly the requested minutes of speech (~15 characters/s en, ~7 chars/s ja at speed 1).
 * --cancel-after N cancels after N chunks and checks the WAV prefix and the time until the speaker is quiet again.
 */
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTtsSpeaker } from "../adapters/desktop/speaker.ts";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { defaultTtsDir } from "../adapters/desktop/tts-model.ts";
import { createWavWriter } from "../adapters/desktop/wav-writer.ts";
import { loadConfig } from "../config.ts";
import { createLongForm } from "../core/longform.ts";
import { createSpeechPlanner } from "../core/speech/planner.ts";
import { systemClock } from "../core/types.ts";

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => {
	const i = args.indexOf(`--${n}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const minutes = Number(flag("minutes") ?? 10);
const lang = flag("lang") === "ja" ? "ja" : "en";
const cancelAfter = flag("cancel-after") === undefined ? undefined : Number(flag("cancel-after"));
const outDir = flag("out") ?? mkdtempSync(join(tmpdir(), "hf-soak-"));
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `soak-${lang}-${minutes}min-${Date.now()}.wav`);

const EN = [
	"The release train leaves every second Tuesday, and anything that is not merged by then waits for the next one.",
	"We measured the cold start three times and the numbers agreed within a few percent, which is rare for this machine.",
	"A small cache in front of the parser removed most of the repeated work, so the nightly job now finishes before breakfast.",
	"If the network drops while the upload is running, the client keeps the partial file and resumes from the last confirmed byte.",
	"Nobody expected the migration to touch so many tables, but the plan held and the rollback was never needed.",
	"The review notes are short: rename two helpers, delete the dead branch, and add a test for the empty input case.",
];
const JA = [
	"今日は天気が良いので、午後は公園まで歩いて行くことにしました。",
	"新しい設定ファイルを読み込むと、画面の表示がすぐに切り替わります。",
	"このプログラムは、入力された文章を小さな部分に分けて順番に読み上げます。",
	"図書館で借りた本を返すのを忘れていたので、帰りに寄ることにしました。",
	"明日の会議までに、資料を二枚にまとめておく必要があります。",
	"長い文章でもメモリの使用量が増えすぎないか、ゆっくり確認しています。",
];
const targetChars = Math.round(minutes * 60 * (lang === "ja" ? 7 : 15));
const sentences = lang === "ja" ? JA : EN;
let text = "";
for (let i = 0; text.length < targetChars; i++) text += `${sentences[i % sentences.length]}${i % 5 === 4 ? "\n\n" : " "}`;

const cfg = loadConfig().config;
const speaker = createTtsSpeaker({
	providers: [createSupertonicProvider({ dir: cfg.models.ttsDir ?? defaultTtsDir(), numThreads: () => cfg.numThreads, numSteps: () => cfg.numSteps })],
	clock: systemClock,
	detectPlayer: () => undefined,
	voice: () => 6,
	speed: () => 1,
});
import { rssMb as rss } from "../units.ts";
const chunks = createSpeechPlanner({ languageSetting: () => lang })(text, "full", lang);
const rssSamples: number[] = [];
let maxLag = 0;
let last = Date.now();
const lag = setInterval(() => {
	const now = Date.now();
	maxLag = Math.max(maxLag, now - last - 50);
	last = now;
}, 50);
const lf = createLongForm({
	speaker,
	clock: systemClock,
	rssMb: rss,
	warnRssMb: () => cfg.longFormWarnRssMb,
	notify: (m, level) => console.log(`[notify ${level ?? "info"}] ${m}`),
	setProgress: () => {},
	openWav: createWavWriter,
});
let cancelledAt = 0;
let quietAt = 0;
speaker.subscribe((e) => {
	if (e.type !== "chunk-done") return;
	rssSamples.push(rss());
	if (rssSamples.length % 25 === 0) console.log(`  chunk ${e.index + 1}/${chunks.length}  RSS ${rss()} MB  max loop lag ${maxLag} ms`);
	if (cancelAfter !== undefined && e.index + 1 === cancelAfter) {
		cancelledAt = Date.now();
		lf.cancel();
	}
});
console.log(`${lang}: ${text.length} chars -> ${chunks.length} chunks (max ${Math.max(...chunks.map((c) => c.text.length))} chars), WAV ${out}`);
const t0 = Date.now();
const startRss = rss();
const started = lf.start({ chunks, wavPath: out, play: false, label: `${minutes} min ${lang} text` });
if (!started.ok) throw new Error(started.reason);
while (lf.active) await new Promise((r) => setTimeout(r, 100));
if (cancelledAt) {
	// the speaker queue is quiet again when a new job would start at once: measure with a tiny silent job
	await new Promise<void>((resolve) => {
		const off = speaker.subscribe((e) => {
			if (e.type === "finished" || e.type === "error") (off(), resolve());
		});
		speaker.speak({ id: 7, chunks: [{ text: "ok.", language: lang }], output: { play: false } });
	});
	quietAt = Date.now();
}
clearInterval(lag);
const wall = (Date.now() - t0) / 1000;
const b = readFileSync(out);
const ok = b.readUInt32LE(4) === b.length - 8 && b.readUInt32LE(40) === b.length - 44;
const seconds = (b.length - 44) / 2 / b.readUInt32LE(24);
const rep = lf.last()!;
console.log(JSON.stringify({
	lang, minutesRequested: minutes, chunks: chunks.length, chunksDone: rep.chunksDone, outcome: rep.outcome,
	audioSeconds: Math.round(seconds * 10) / 10, wallSeconds: Math.round(wall * 10) / 10, rtf: Math.round((wall / seconds) * 1000) / 1000,
	rssStartMb: startRss, rssFirstChunkMb: rssSamples[0], rssEndMb: rep.rssEndMb, rssPeakMb: rep.rssPeakMb,
	rssAt25PctMb: rssSamples[Math.floor(rssSamples.length * 0.25)], rssAt50PctMb: rssSamples[Math.floor(rssSamples.length * 0.5)], rssAt75PctMb: rssSamples[Math.floor(rssSamples.length * 0.75)],
	maxEventLoopLagMs: maxLag, wavValid: ok, wavBytes: b.length, wav: out,
	...(cancelledAt ? { cancelToQuietMs: quietAt - cancelledAt } : {}),
}, null, 1));
process.exit(ok ? 0 : 1);
