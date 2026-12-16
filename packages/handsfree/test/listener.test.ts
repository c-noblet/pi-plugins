import { test } from "node:test";
import assert from "node:assert/strict";
import { createDesktopListener, friendlyMicError, type DesktopListenerDeps } from "../adapters/desktop/listener.ts";
import type { ListenerEvent } from "../core/types.ts";
import { FakeMic, FakeStt, pcmChunks } from "./desktop-fakes.ts";
import { FakeClock } from "./fakes.ts";

const tick = () => new Promise<void>((r) => setImmediate(r));

function setup(over: Partial<DesktopListenerDeps> = {}, stt = new FakeStt()) {
	const clock = new FakeClock();
	const mic = new FakeMic();
	let opens = 0;
	const l = createDesktopListener({ clock, openMic: async () => (opens++, mic), getStt: async () => stt, warmupMs: 0, ...over });
	const events: ListenerEvent[] = [];
	l.subscribe((e) => events.push(e));
	const types = () => events.map((e) => e.type);
	return { l, mic, clock, stt, events, types, opens: () => opens };
}

test("VAD silence ends the utterance: utterance-end then transcript with detected language", async () => {
	const s = setup({}, new FakeStt({ text: "Bonjour tout le monde", language: "fr" }));
	await s.l.start();
	s.mic.speak(1000);
	s.mic.emit("silence");
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), ["utterance-end", "transcript"]);
	const t = s.events.find((e) => e.type === "transcript")!;
	assert.deepEqual((t as any).transcript, { text: "Bonjour tout le monde", language: "fr", confidence: 0.9 });
	assert.equal(s.mic.stopped, 1);
	assert.equal(s.stt.calls[0], 16000, "1 s of 16 kHz audio reached the engine");
});

test("stop() (toggle key) ends capture and transcribes, without utterance-end", async () => {
	const s = setup();
	await s.l.start();
	s.mic.speak(800);
	s.l.stop();
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), ["transcript"]);
});

test("level events carry RMS for the UI", async () => {
	const s = setup();
	await s.l.start();
	s.mic.speak(200, 8192);
	const levels = s.events.filter((e) => e.type === "level").map((e) => (e as any).level as number);
	assert.equal(levels.length, 2);
	assert.ok(Math.abs(levels[0]! - 0.25) < 0.01);
});

test("cancel() discards: no transcript, STT never called, mic closed", async () => {
	const s = setup();
	await s.l.start();
	s.mic.speak(800);
	s.l.cancel();
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), []);
	assert.equal(s.stt.calls.length, 0);
	assert.equal(s.mic.stopped, 1);
});

test("cancel() during transcription drops the late transcript", async () => {
	let release!: () => void;
	const stt = new FakeStt();
	stt.recognize = async () => {
		await new Promise<void>((r) => (release = r));
		return { text: "late", language: "en" };
	};
	const s = setup({}, stt);
	await s.l.start();
	s.mic.speak(800);
	s.l.stop();
	await tick();
	s.l.cancel();
	release();
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), []);
});

test("hallucinated / empty transcripts become an empty transcript (nothing to send)", async () => {
	for (const text of ["Thank you.", "", "Thanks for watching!"]) {
		const s = setup({}, new FakeStt({ text, language: "en" }));
		await s.l.start();
		s.mic.speak(800);
		s.l.stop();
		await tick();
		const t = s.events.find((e) => e.type === "transcript") as any;
		assert.equal(t.transcript.text, "", text);
		assert.equal(t.transcript.confidence, 0);
	}
});

test("silent or too-short audio never reaches Whisper", async () => {
	const quiet = setup();
	await quiet.l.start();
	quiet.mic.speak(1000, 10);
	quiet.l.stop();
	await tick();
	assert.equal(quiet.stt.calls.length, 0);
	assert.equal((quiet.events.find((e) => e.type === "transcript") as any).transcript.text, "");

	const short = setup();
	await short.l.start();
	short.mic.speak(100);
	short.l.stop();
	await tick();
	assert.equal(short.stt.calls.length, 0);
	assert.ok(short.types().includes("transcript"));
});

test("no speech at all ends the utterance after the timeout (empty transcript)", async () => {
	const s = setup();
	await s.l.start();
	s.mic.silenceFrames(500);
	s.clock.advance(15_000);
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), ["utterance-end", "transcript"]);
	assert.equal(s.stt.calls.length, 0);
});

test("the no-speech timer does not fire once speech was heard; the 28 s cap does", async () => {
	const s = setup();
	await s.l.start();
	s.mic.speak(500);
	s.clock.advance(15_000);
	await tick();
	assert.equal(s.types().includes("utterance-end"), false);
	s.clock.advance(13_000);
	await tick();
	assert.deepEqual(s.types().filter((t) => t !== "level"), ["utterance-end", "transcript"]);
});

test("mic open failure rejects start() once with a clear message; next start works (no wedge)", async () => {
	let fail = true;
	const mic = new FakeMic();
	const s = setup({
		openMic: async () => {
			if (fail) throw new Error("Device or resource busy");
			return mic;
		},
	});
	await assert.rejects(s.l.start(), /microphone is busy/);
	assert.deepEqual(s.events, [], "no extra error event: the rejection is the single report");
	fail = false;
	await s.l.start();
	mic.speak(800);
	s.l.stop();
	await tick();
	assert.ok(s.types().includes("transcript"));
});

test("no input device is reported as such", () => {
	assert.match(friendlyMicError(new Error("No default input device available")), /no microphone found/);
	assert.match(friendlyMicError(new Error("weird")), /microphone unavailable: weird/);
});

test("model missing: preflight throws before any capture", async () => {
	const s = setup({
		preflight: () => {
			throw new Error("handsfree: Whisper model not found in /x. Run /handsfree download");
		},
	});
	await assert.rejects(s.l.start(), /Run \/handsfree download/);
	assert.equal(s.opens(), 0);
});

test("STT failure emits one error event; listener is reusable", async () => {
	const stt = new FakeStt(new Error("onnx exploded"));
	const s = setup({}, stt);
	await s.l.start();
	s.mic.speak(800);
	s.l.stop();
	await tick();
	const errs = s.events.filter((e) => e.type === "error") as any[];
	assert.equal(errs.length, 1);
	assert.match(errs[0].message, /transcription failed: onnx exploded/);
	stt.result = { text: "works again", language: "en" };
	await s.l.start();
	s.mic.speak(800);
	s.l.stop();
	await tick();
	assert.ok((s.events.at(-1) as any).transcript.text === "works again");
});

test("a mic error mid-capture emits one error and frees the listener", async () => {
	const s = setup();
	await s.l.start();
	s.mic.speak(300);
	s.mic.emit("error", new Error("stream closed"));
	await tick();
	assert.equal(s.events.filter((e) => e.type === "error").length, 1);
	assert.equal(s.mic.stopped, 1);
	await s.l.start(); // not wedged
	assert.equal(s.opens(), 2);
});

test("stop() while the mic is still opening ends cleanly and closes the late mic", async () => {
	let resolve!: (m: FakeMic) => void;
	const mic = new FakeMic();
	const s = setup({ openMic: () => new Promise((r) => (resolve = r)) });
	const started = s.l.start();
	s.l.stop();
	await tick();
	resolve(mic);
	await started;
	assert.equal(mic.stopped, 1);
	assert.deepEqual(s.types(), ["transcript"]);
	assert.equal((s.events[0] as any).transcript.text, "");
});

test("start() while already capturing is a no-op", async () => {
	const s = setup();
	await s.l.start();
	await s.l.start();
	assert.equal(s.opens(), 1);
});

test("warm-up audio is dropped (DC step after mic open never reaches Whisper)", async () => {
	const s = setup({ warmupMs: 400 });
	await s.l.start();
	s.mic.speak(1000);
	s.l.stop();
	await tick();
	assert.equal(s.stt.calls[0], 9600, "1000 ms captured - 400 ms warm-up = 600 ms of samples");
});

test("a decaying DC offset (floating mic input) is filtered out: no speech, Whisper not called", async () => {
	const s = setup();
	await s.l.start();
	// Constant +20000 for 2 s, as seen from a mic with a DC step; no VAD speech event.
	for (let t = 0; t < 2000; t += 100) {
		const b = Buffer.alloc(3200);
		for (let i = 0; i < 1600; i++) b.writeInt16LE(20000, i * 2);
		s.mic.emit("data", b);
	}
	s.l.stop();
	await tick();
	assert.equal(s.stt.calls.length, 0);
	assert.equal((s.events.find((e) => e.type === "transcript") as any).transcript.text, "");
});

test("loud audio without a VAD event still counts as speech after 5 loud chunks, 4 are not enough", async () => {
	const loud = async (ms: number) => {
		const s = setup();
		await s.l.start();
		pcmChunks(ms, 6000).forEach((c) => s.mic.emit("data", c)); // data only, no speech event
		s.l.stop();
		await tick();
		return s.stt.calls.length;
	};
	assert.equal(await loud(500), 1);
	assert.equal(await loud(400), 0);
});

test("VAD speech event during the warm-up is ignored", async () => {
	const s = setup({ warmupMs: 400 });
	await s.l.start();
	s.mic.emit("speech");
	s.mic.silenceFrames(1000);
	s.l.stop();
	await tick();
	assert.equal(s.stt.calls.length, 0);
});
