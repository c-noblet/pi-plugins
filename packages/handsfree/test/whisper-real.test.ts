/**
 * Real Whisper (sherpa-onnx, base int8) through the real Listener pipeline, fed by a fake mic that plays
 * recorded WAV fixtures (Supertonic TTS speech, 16 kHz mono; NOT human speech). Skipped when the model
 * directory (~/.pi/models/whisper-base) or sherpa-onnx-node is not available.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { createDesktopListener } from "../adapters/desktop/listener.ts";
import { findWhisperModel } from "../adapters/desktop/models.ts";
import { createSttEngine, type SttEngine } from "../adapters/desktop/stt-engine.ts";
import type { ListenerEvent } from "../core/types.ts";
import { FakeMic, pcmChunks, readWav } from "./desktop-fakes.ts";
import { FakeClock } from "./fakes.ts";

// os.homedir() follows $HOME, which other tests redirect: use the real one for the shared model dir.
const model = findWhisperModel(process.env.HANDSFREE_TEST_MODEL_DIR ?? join(homedir(), ".pi", "models", "whisper-base"));
const skip = model ? false : "whisper-base model not installed";

let engine: Promise<SttEngine> | undefined;
const getStt = () =>
	(engine ??= createSttEngine({ encoderPath: model!.encoderPath, decoderPath: model!.decoderPath, tokensPath: model!.tokensPath, numThreads: 4 }));

async function transcribe(audio: Buffer[]): Promise<ListenerEvent[]> {
	const mic = new FakeMic();
	const l = createDesktopListener({ clock: new FakeClock(), openMic: async () => mic, getStt, warmupMs: 0 });
	const events: ListenerEvent[] = [];
	const done = new Promise<void>((res) =>
		l.subscribe((e) => {
			events.push(e);
			if (e.type === "transcript" || e.type === "error") res();
		}),
	);
	await l.start();
	mic.emit("speech");
	for (const c of audio) mic.emit("data", c);
	mic.emit("silence");
	await done;
	return events;
}

function chunked(file: string): Buffer[] {
	const { pcm, sampleRate } = readWav(join(import.meta.dirname, "fixtures", file));
	assert.equal(sampleRate, 16000);
	const out: Buffer[] = [];
	for (let i = 0; i < pcm.length; i += 3200) out.push(pcm.subarray(i, i + 3200));
	return out;
}

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "");

test("english fixture -> transcript text + language en", { skip, timeout: 60_000 }, async () => {
	const ev = await transcribe(chunked("short-en.wav"));
	const t = (ev.find((e) => e.type === "transcript") as any).transcript;
	assert.equal(words(t.text), "the quick brown fox jumps over the lazy dog near the quiet river");
	assert.equal(t.language, "en");
});

test("french fixture -> language auto-detected as fr", { skip, timeout: 60_000 }, async () => {
	const ev = await transcribe(chunked("short-fr.wav"));
	const t = (ev.find((e) => e.type === "transcript") as any).transcript;
	assert.equal(t.language, "fr");
	assert.match(words(t.text), /petit chat dort/);
});

test("pure silence/noise never produces text (RMS gate / hallucination filter)", { skip, timeout: 60_000 }, async () => {
	const ev = await transcribe(pcmChunks(3000, 30));
	const t = (ev.find((e) => e.type === "transcript") as any).transcript;
	assert.equal(t.text, "");
});
