/**
 * Fallback TTS providers (ticket 10): install, measure, verify without a human, and A/B-listen against Supertonic.
 *
 *   node scripts/fallback-check.ts --download          # install piper-fr, piper-de, kokoro-ja into ~/.pi/models/ (147+21+21 MB, network)
 *   node scripts/fallback-check.ts --verify            # NO playback. Per provider (each in its own process: clean memory numbers) and per
 *                                                      #   language, the fallback AND Supertonic on the same sentence: audio seconds, RTF, load time,
 *                                                      #   RSS growth, non-silent share, Whisper round trip + word/char recall (a rough PROXY for
 *                                                      #   intelligibility, not naturalness). Then the run-time fallback through the real Speaker
 *                                                      #   (captured player bytes). --out <dir> keeps the wav files. Exit 1 on silence/failed fallback.
 *   node scripts/fallback-check.ts --listen [fr de ja] # LISTEN: for each language, "Supertonic" then the fallback, same sentence, announced.
 *   node scripts/fallback-check.ts --voices ja         # LISTEN: every Kokoro Japanese voice, announced.
 * Never touches ~/.config/handsfree (providers/voices are fixed here). Honours HANDSFREE_PLAYER, PIPEWIRE_NODE / PULSE_SINK.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, cpSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectPlayer } from "../adapters/desktop/player.ts";
import { createTtsSpeaker } from "../adapters/desktop/speaker.ts";
import { createSttEngine } from "../adapters/desktop/stt-engine.ts";
import { createSupertonicProvider } from "../adapters/desktop/supertonic.ts";
import { VOICE_PACKS, createVoicePackProvider, defaultPackDir, ensurePackDownloaded, findPackModel, packByName, KOKORO_JA_VOICES } from "../adapters/desktop/sherpa-voices.ts";
import { defaultSttDir, requireWhisperModel } from "../adapters/desktop/models.ts";
import { computeRmsFloat32 } from "../adapters/desktop/pcm.ts";
import { defaultTtsDir } from "../adapters/desktop/tts-model.ts";
import { systemClock, type SpeakChunk, type SpeakerEvent, type TtsProvider } from "../core/types.ts";

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => {
	const i = args.indexOf(`--${n}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const SELF = fileURLToPath(import.meta.url);
const SAMPLES: Record<string, string> = {
	fr: "Bonjour, je suis ton assistant. J'ai renommé la fonction et tous les tests passent.",
	de: "Hallo, ich bin dein Assistent. Ich habe die Funktion umbenannt und alle Tests bestehen.",
	ja: "こんにちは、パイアシスタントです。関数の名前を変更し、すべてのテストが通りました。",
};
const KANA_ONLY_JA = "こんにちは、わたしはパイのアシスタントです。かんすうのなまえをへんこうして、すべてのテストがとおりました。";
const THREADS = Number(process.env.HF_THREADS ?? 4);
import { rssMb as mb } from "../units.ts";

function supertonic(): TtsProvider {
	return createSupertonicProvider({ dir: defaultTtsDir(), numThreads: () => THREADS, numSteps: () => 8 });
}
function pack(name: string): TtsProvider {
	const p = packByName(name)!;
	return createVoicePackProvider({ pack: p, dir: () => defaultPackDir(p), numThreads: () => THREADS });
}
const providerByName = (name: string): TtsProvider => (name === "supertonic-3" ? supertonic() : pack(name));

async function synth(p: TtsProvider, text: string, lang: string, voice?: string | number): Promise<{ samples: Float32Array; rate: number; ms: number }> {
	const parts: Float32Array[] = [];
	let rate = 0;
	const t0 = performance.now();
	await p.synthesize({ text, language: lang, voice, speed: 1 }, (c) => (parts.push(c.samples), (rate = c.sampleRate)), new AbortController().signal);
	const ms = performance.now() - t0;
	const all = new Float32Array(parts.reduce((a, b) => a + b.length, 0));
	let o = 0;
	for (const q of parts) (all.set(q, o), (o += q.length));
	return { samples: all, rate, ms };
}

function wav(samples: Float32Array, rate: number): Buffer {
	const b = Buffer.alloc(44 + samples.length * 2);
	b.write("RIFF", 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write("WAVEfmt ", 8);
	b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
	b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(samples.length * 2, 40);
	samples.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
	return b;
}

const norm = (s: string): string => s.toLowerCase().normalize("NFKC").replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
/** Share of reference units (words; characters for ja) found in the hypothesis (multiset). Proxy only. */
export function recall(reference: string, hypothesis: string, lang: string): number {
	const split = (s: string): string[] => (lang === "ja" ? [...norm(s).replace(/ /g, "")] : norm(s).split(" ").filter(Boolean));
	const ref = split(reference);
	const pool = new Map<string, number>();
	for (const w of split(hypothesis)) pool.set(w, (pool.get(w) ?? 0) + 1);
	let hit = 0;
	for (const w of ref) if ((pool.get(w) ?? 0) > 0) (hit++, pool.set(w, pool.get(w)! - 1));
	return ref.length ? hit / ref.length : 0;
}

// ---------------------------------------------------------------- child: one provider, one language, one process
if (args[0] === "--child") {
	const [, name, lang, textKey] = args;
	const text = textKey === "kana" ? KANA_ONLY_JA : SAMPLES[lang!]!;
	const p = providerByName(name!);
	const rss0 = mb();
	const tl = performance.now();
	await p.warmUp?.();
	const loadMs = performance.now() - tl;
	const rssLoaded = mb();
	const first = await synth(p, "Test.", lang!); // not timed: first call is slower
	void first;
	const r = await synth(p, text, lang!);
	const secs = r.samples.length / r.rate;
	const frame = Math.round(r.rate * 0.02);
	let active = 0, frames = 0, peak = 0;
	for (let i = 0; i + frame <= r.samples.length; i += frame, frames++) if (computeRmsFloat32(r.samples.subarray(i, i + frame)) > 0.01) active++;
	for (const v of r.samples) peak = Math.max(peak, Math.abs(v));
	const m = requireWhisperModel(defaultSttDir());
	const rssBeforeStt = mb();
	const stt = await createSttEngine({ encoderPath: m.encoderPath, decoderPath: m.decoderPath, tokensPath: m.tokensPath, numThreads: THREADS });
	const rt = await stt.recognize(r.samples, r.rate);
	const out = flag("out");
	if (out) writeFileSync(join(out, `${name}-${lang}${textKey === "kana" ? "-kana" : ""}.wav`), wav(r.samples, r.rate));
	console.log(JSON.stringify({
		name, lang, textKey: textKey ?? "default", rate: r.rate, secs, synthMs: r.ms, rtf: r.ms / 1000 / secs, loadMs, rssBase: rss0, rssLoaded, rssAfterSynth: rssBeforeStt,
		peakRss: Math.round(process.resourceUsage().maxRSS / 1024), activeShare: frames ? active / frames : 0, peak, rms: computeRmsFloat32(r.samples),
		whisperLang: rt.language, whisper: rt.text, recall: recall(text, rt.text, lang!),
	}));
	process.exit(0);
}

// ---------------------------------------------------------------- download
if (args.includes("--download")) {
	for (const p of VOICE_PACKS) {
		let last = -10;
		const t0 = performance.now();
		const paths = await ensurePackDownloaded(p, defaultPackDir(p), (e) => {
			if (e.phase !== "downloading") return console.log(`  ${p.name}: ${e.phase}`);
			const pct = e.percent ?? -1;
			if (pct >= last + 25 || pct === 100) (console.log(`  ${p.name}: ${pct}%`), (last = pct));
		});
		console.log(`${p.name}: ready in ${paths.dir} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
	}
	process.exit(0);
}

const missing = VOICE_PACKS.filter((p) => !findPackModel(p, defaultPackDir(p)));

// ---------------------------------------------------------------- verify
if (args.includes("--verify")) {
	if (missing.length) (console.log(`models missing: ${missing.map((p) => p.name).join(", ")}. Run: node scripts/fallback-check.ts --download`), process.exit(1));
	const out = flag("out");
	if (out) mkdirSync(out, { recursive: true });
	let failed = false;
	const jobs: [string, string, string?][] = [
		["supertonic-3", "fr"], ["piper-fr", "fr"], ["supertonic-3", "de"], ["piper-de", "de"],
		["supertonic-3", "ja"], ["kokoro-ja", "ja"], ["supertonic-3", "ja", "kana"], ["kokoro-ja", "ja", "kana"],
	];
	console.log(`threads ${THREADS}; each row = a fresh process (RSS = process RSS growth by loading that one engine; "Whisper recall" is a PROXY: share of the sentence's words (ja: characters) Whisper base heard back)\n`);
	for (const [name, lang, key] of jobs) {
		const r = spawnSync(process.execPath, [SELF, "--child", name, lang, key ?? "", ...(out ? ["--out", out] : [])], { encoding: "utf8", maxBuffer: 1 << 24 });
		const line = r.stdout.trim().split("\n").at(-1) ?? "";
		let j: Record<string, any>;
		try {
			j = JSON.parse(line);
		} catch {
			console.log(`FAIL ${name} ${lang}: no result (exit ${r.status}) ${r.stderr.slice(-300)}`);
			failed = true;
			continue;
		}
		const ok = j.secs > 1 && j.peak > 0.05 && j.activeShare > 0.3 && j.whisperLang === lang;
		failed ||= !ok;
		console.log(`${ok ? "OK  " : "FAIL"} ${name.padEnd(12)} ${lang}${key ? " (kana only)" : ""}: ${j.secs.toFixed(2)} s @ ${j.rate} Hz, RTF ${j.rtf.toFixed(3)} (4 thr), load ${(j.loadMs / 1000).toFixed(2)} s, RSS ${j.rssBase}->${j.rssLoaded}->${j.rssAfterSynth} MB (+${j.rssAfterSynth - j.rssBase}), non-silent ${(100 * j.activeShare).toFixed(0)} %, peak ${j.peak.toFixed(2)}, Whisper lang ${j.whisperLang}, recall ${(100 * j.recall).toFixed(0)} %`);
		console.log(`       heard: "${j.whisper}"`);
	}

	// Run-time fallback through the REAL Speaker with real providers; the player is replaced by a byte counter (nothing audible).
	console.log("\nrun-time fallback (real providers, real Speaker, captured player bytes):");
	const tmp = mkdtempSync(join(tmpdir(), "hf-fb-"));
	const noticeLog: string[] = [];
	const fr = packByName("piper-fr")!;
	// (a) piper-fr preferred but its model dir is empty -> Supertonic speaks, one notice.
	// (b) piper-de present but its onnx truncated (corrupt) -> real load error -> Supertonic speaks, one notice.
	const de = packByName("piper-de")!;
	const corrupt = join(tmp, "de");
	cpSync(findPackModel(de, defaultPackDir(de))!.dir, corrupt, { recursive: true });
	const onnx = readdirSync(corrupt).find((n) => n.endsWith(".onnx"))!;
	truncateSync(join(corrupt, onnx), 1000);
	const st = supertonic();
	const providers: TtsProvider[] = [
		st,
		createVoicePackProvider({ pack: fr, dir: () => join(tmp, "empty"), numThreads: () => THREADS }),
		createVoicePackProvider({ pack: de, dir: () => corrupt, numThreads: () => THREADS }),
		pack("kokoro-ja"),
	];
	const bytes: number[] = [];
	const events: SpeakerEvent[] = [];
	const fakeChild = () => {
		let n = 0;
		bytes.push(0);
		const idx = bytes.length - 1;
		const child: any = {
			stdin: { write: (b: Buffer) => ((bytes[idx] = n += b.length), true), end: () => queueMicrotask(() => child.emit("close", 0, null)), destroy: () => {}, on: () => undefined },
			stderr: { on: () => undefined },
			kill: () => true,
			on: (ev: string, cb: (...a: unknown[]) => void) => ((child.handlers[ev] ??= []).push(cb), child),
			once: (ev: string, cb: (...a: unknown[]) => void) => child.on(ev, cb),
			emit: (ev: string, ...a: unknown[]) => (child.handlers[ev] ?? []).forEach((f: (...x: unknown[]) => void) => f(...a)),
			handlers: {} as Record<string, ((...a: unknown[]) => void)[]>,
		};
		return child;
	};
	const speaker = createTtsSpeaker({
		providers,
		preferredProvider: (l) => ({ fr: "piper-fr", de: "piper-de", ja: "kokoro-ja" } as Record<string, string>)[l],
		clock: systemClock,
		detectPlayer: () => detectPlayer({ forced: "aplay", exists: () => true, path: "/bin" }),
		spawn: (() => fakeChild()) as never,
		voice: () => undefined,
		speed: () => 1,
		notify: (m) => noticeLog.push(m),
	});
	speaker.subscribe((e) => events.push(e));
	let id = 0;
	const say = async (chunks: SpeakChunk[]): Promise<void> => {
		const job = ++id;
		await new Promise<void>((resolve) => {
			const off = speaker.subscribe((e) => e.jobId === job && (e.type === "finished" || e.type === "error") && (off(), resolve()));
			speaker.speak({ id: job, chunks });
		});
	};
	const rep = (label: string, ok: boolean, detail: string): void => {
		failed ||= !ok;
		console.log(`${ok ? "OK  " : "FAIL"} ${label}: ${detail}`);
	};
	await say([{ text: SAMPLES.fr!, language: "fr" }]);
	rep("fr, piper-fr model missing", events.at(-1)?.type === "finished" && bytes[0]! > 44100 * 2, `${events.at(-1)?.type}, ${(bytes[0]! / 2 / 44100).toFixed(1)} s of audio at the Supertonic rate; notice: ${noticeLog.at(-1)}`);
	await say([{ text: SAMPLES.de!, language: "de" }]);
	rep("de, piper-de model corrupt", events.at(-1)?.type === "finished" && bytes[1]! > 44100 * 2 && noticeLog.length === 2, `${events.at(-1)?.type}, ${(bytes[1]! / 2 / 44100).toFixed(1)} s; notice: ${noticeLog.at(-1)}`);
	await say([{ text: SAMPLES.fr!, language: "fr" }]);
	rep("fr again: the notice is not repeated", events.at(-1)?.type === "finished" && noticeLog.length === 2, `${noticeLog.length} notices in total`);
	// (c) mixed rates in one job: piper-fr healthy at 22.05 kHz after Supertonic 44.1 kHz audio (resampled to the player rate).
	const healthyProviders: TtsProvider[] = [st, pack("piper-fr")];
	const sp2 = createTtsSpeaker({ providers: healthyProviders, preferredProvider: (l) => (l === "fr" ? "piper-fr" : undefined), clock: systemClock, detectPlayer: () => detectPlayer({ forced: "aplay", exists: () => true, path: "/bin" }), spawn: (() => fakeChild()) as never, voice: () => undefined, speed: () => 1 });
	const before = bytes.length;
	await new Promise<void>((resolve) => {
		const off = sp2.subscribe((e) => (e.type === "finished" || e.type === "error") && (off(), resolve()));
		sp2.speak({ id: 1, chunks: [{ text: "This is an English sentence.", language: "en", pauseAfterMs: 0 }, { text: SAMPLES.fr!, language: "fr" }] });
	});
	const [enOnly, both] = [await synth(st, "This is an English sentence.", "en"), await synth(pack("piper-fr"), SAMPLES.fr!, "fr")];
	const expectSecs = enOnly.samples.length / enOnly.rate + both.samples.length / both.rate;
	const gotSecs = bytes[before]! / 2 / 44100;
	rep("en (Supertonic 44.1 kHz) + fr (Piper 22.05 kHz) in ONE player stream", Math.abs(gotSecs - expectSecs) < 0.3, `captured ${gotSecs.toFixed(2)} s vs ${expectSecs.toFixed(2)} s expected at the first provider's rate`);
	process.exit(failed ? 1 : 0);
}

// ---------------------------------------------------------------- listen
let id = 0;
async function say(provider: TtsProvider, lang: string, text: string, voice?: string | number): Promise<void> {
	// A one-provider Speaker so exactly this engine is heard.
	const sp = createTtsSpeaker({ providers: [provider], clock: systemClock, detectPlayer: () => detectPlayer({ forced: flag("player") ?? (process.env.HANDSFREE_PLAYER || undefined) }), voice: () => voice, speed: () => 1 });
	const job = ++id;
	await new Promise<void>((resolve) => {
		const off = sp.subscribe((e) => {
			if (e.type === "error") console.log(`  error: ${e.message}`);
			if (e.type === "finished" || e.type === "error") (off(), resolve());
		});
		sp.speak({ id: job, chunks: [{ text, language: lang }] });
	});
}
if (args.includes("--voices")) {
	if (missing.some((p) => p.name === "kokoro-ja")) (console.log("kokoro-ja model missing: node scripts/fallback-check.ts --download"), process.exit(1));
	const k = pack("kokoro-ja");
	for (const [n, sid] of Object.entries(KOKORO_JA_VOICES)) {
		console.log(`== kokoro-ja voice ${n} (${sid})   keep it: /handsfree provider voice kokoro-ja ${n}`);
		await say(k, "ja", SAMPLES.ja!, sid);
	}
	process.exit(0);
}
const langs = args.filter((a) => ["fr", "de", "ja"].includes(a));
if (missing.length) (console.log(`models missing: ${missing.map((p) => p.name).join(", ")}. Run: node scripts/fallback-check.ts --download`), process.exit(1));
const fallbackOf: Record<string, string> = { fr: "piper-fr", de: "piper-de", ja: "kokoro-ja" };
for (const lang of langs.length ? langs : ["fr", "de", "ja"]) {
	console.log(`\n== ${lang}: ${SAMPLES[lang]}`);
	console.log("   1) Supertonic 3 (voice 6, the default)");
	await say(supertonic(), lang, SAMPLES[lang]!, 6);
	console.log(`   2) ${fallbackOf[lang]}  (switch: /handsfree provider ${lang} ${fallbackOf[lang]})`);
	await say(pack(fallbackOf[lang]!), lang, SAMPLES[lang]!);
}
console.log("\nVerdict wanted per language: which sounds better (pronunciation, naturalness, no garbling)? Write it in ticket 10 / spec open question 10.");
process.exit(0);
