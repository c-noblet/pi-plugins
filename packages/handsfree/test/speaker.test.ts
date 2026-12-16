import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createTtsSpeaker, formatSpeakerStats } from "../adapters/desktop/speaker.ts";
import { detectPlayer, type ChildLike } from "../adapters/desktop/player.ts";
import { createController } from "../core/controller.ts";
import type { PcmChunk, SpeakerEvent, SynthesizeRequest, TtsProvider } from "../core/types.ts";
import { FakeClock, FakeListener, FakeSurface, FakeTrigger, flush } from "./fakes.ts";

const RATE = 1000; // 1 kHz keeps buffers tiny: 1 s = 1000 samples

class FakeChild extends EventEmitter {
	written: Buffer[] = [];
	signals: string[] = [];
	ended = false;
	stderr = new EventEmitter();
	stdin = { write: (b: Buffer) => (this.written.push(b), true), end: () => void (this.ended = true), destroy: () => {}, on: () => undefined };
	kill(sig?: NodeJS.Signals): boolean {
		this.signals.push(sig ?? "SIGTERM");
		queueMicrotask(() => this.emit("close", null, sig ?? "SIGTERM"));
		return true;
	}
	get bytes(): number {
		return this.written.reduce((n, b) => n + b.length, 0);
	}
}

interface Pending {
	req: SynthesizeRequest;
	signal: AbortSignal;
	/** Deliver audio (seconds). */
	push(seconds: number, amp?: number): void;
	/** Complete the synthesis normally. */
	done(): void;
}

class FakeProvider implements TtsProvider {
	name = "fake";
	ready = true;
	langs = ["en", "fr"];
	pending: Pending[] = [];
	calls: SynthesizeRequest[] = [];
	throwNext: Error | undefined;
	supports = (l: string) => this.langs.includes(l);
	isReady = () => this.ready;
	notReadyMessage = () => "model missing: run /handsfree download tts";
	synthesize(req: SynthesizeRequest, onChunk: (c: PcmChunk) => void, signal: AbortSignal) {
		this.calls.push(req);
		if (this.throwNext) return Promise.reject(this.throwNext);
		return new Promise<{ audioSeconds: number; synthMs: number }>((resolve) => {
			let audio = 0;
			const p: Pending = {
				req,
				signal,
				push: (s, amp = 0.5) => {
					if (signal.aborted) return; // like returning 0 from the native callback
					audio += s;
					onChunk({ samples: new Float32Array(s * RATE).fill(amp), sampleRate: RATE });
				},
				done: () => resolve({ audioSeconds: audio, synthMs: audio * 100 }),
			};
			signal.addEventListener("abort", () => resolve({ audioSeconds: audio, synthMs: 0 }), { once: true });
			this.pending.push(p);
		});
	}
}

function rig(opts: { player?: boolean; maxLead?: number; extra?: TtsProvider[]; voice?: (l: string, p: string | undefined) => number | undefined; preferred?: (l: string) => string | undefined } = {}) {
	const clock = new FakeClock();
	const provider = new FakeProvider();
	const children: FakeChild[] = [];
	const events: SpeakerEvent[] = [];
	const speaker = createTtsSpeaker({
		providers: [provider, ...(opts.extra ?? [])],
		preferredProvider: opts.preferred,
		clock,
		detectPlayer: () => (opts.player === false ? undefined : detectPlayer({ path: "/bin", forced: "aplay", exists: () => true })),
		spawn: () => {
			const c = new FakeChild();
			children.push(c);
			return c as unknown as ChildLike;
		},
		voice: opts.voice ?? (() => 3),
		speed: () => 1.25,
		maxLeadSeconds: opts.maxLead,
		peakRssMb: () => 500,
	});
	speaker.subscribe((e) => events.push(e));
	return { clock, provider, children, events, speaker };
}
const types = (r: { events: SpeakerEvent[] }) => r.events.map((e) => e.type);

test("plays chunk 1 while chunk 2 is still pending; started after first audio; finished after the player drains", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "en", pauseAfterMs: 300 }, { text: "two", language: "fr" }] });
	await flush();
	assert.deepEqual(types(r), [], "nothing before audio exists");
	assert.deepEqual(r.provider.calls[0], { text: "one", language: "en", voice: 3, speed: 1.25 });
	r.provider.pending[0]!.push(1);
	assert.deepEqual(types(r), ["started"]);
	assert.equal(r.children[0]!.bytes, 2000, "1 s of s16le written to the player before chunk 2 was requested");
	assert.equal(r.provider.calls.length, 1);
	r.provider.pending[0]!.done();
	await flush();
	assert.deepEqual(types(r), ["started", "chunk-done"]);
	assert.equal(r.provider.calls[1]!.language, "fr");
	assert.equal(r.children[0]!.bytes, 2000 + 600, "0.3 s of silence after chunk 1");
	r.provider.pending[1]!.push(2);
	r.provider.pending[1]!.done();
	await flush();
	assert.deepEqual(types(r), ["started", "chunk-done", "chunk-done"]);
	assert.equal(r.children[0]!.ended, true, "stdin closed: player drains and exits");
	r.children[0]!.emit("close", 0, null);
	await flush();
	assert.deepEqual(types(r), ["started", "chunk-done", "chunk-done", "finished"]);
	assert.equal(r.children[0]!.bytes, 2000 + 600 + 4000);
	assert.equal(r.children.length, 1, "one player process per job");
});

test("no silence after the last chunk even if pauseAfterMs is set", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "en", pauseAfterMs: 500 }] });
	await flush();
	r.provider.pending[0]!.push(1);
	r.provider.pending[0]!.done();
	await flush();
	assert.equal(r.children[0]!.bytes, 2000);
});

test("cancel stops the player and the synthesis, emits nothing, and reports no finished", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "en" }, { text: "two", language: "en" }] });
	await flush();
	r.provider.pending[0]!.push(1);
	r.speaker.cancel();
	assert.deepEqual(r.children[0]!.signals, ["SIGTERM"]);
	assert.equal(r.provider.pending[0]!.signal.aborted, true);
	r.provider.pending[0]!.push(1); // late audio from the native callback is dropped
	await flush();
	assert.equal(r.children[0]!.bytes, 2000);
	assert.equal(r.provider.calls.length, 1, "second chunk never requested");
	assert.deepEqual(types(r), ["started"]);
});

test("cancel before the first audio: no player is ever spawned", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "en" }] });
	await flush();
	r.speaker.cancel();
	r.provider.pending[0]!.push(1);
	await flush();
	assert.equal(r.children.length, 0);
	assert.deepEqual(types(r), []);
});

test("a job queued after a cancel waits for the aborted synthesis, then plays on a fresh player", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "old", language: "en" }] });
	await flush();
	r.provider.pending[0]!.push(1);
	r.speaker.cancel();
	r.speaker.speak({ id: 2, chunks: [{ text: "new", language: "en" }] });
	await flush();
	assert.equal(r.provider.calls.length, 2, "engine handed over after the aborted request returned");
	r.provider.pending[1]!.push(1);
	r.provider.pending[1]!.done();
	await flush();
	assert.equal(r.children.length, 2);
	r.children[1]!.emit("close", 0, null);
	await flush();
	assert.deepEqual(r.events.filter((e) => e.type === "finished").map((e) => e.jobId), [2]);
	assert.ok(r.events.every((e) => e.jobId === 2 || e.type === "started"), "no events of the cancelled job after cancel");
});

test("error paths: no player, model missing, unsupported language, synth throws", async () => {
	let r = rig({ player: false });
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "en" }] });
	await flush();
	assert.equal(r.events.length, 1);
	assert.match((r.events[0] as { message: string }).message, /no audio player found/);

	r = rig();
	r.provider.ready = false;
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "en" }] });
	await flush();
	assert.deepEqual(r.events, [{ type: "error", jobId: 1, message: "model missing: run /handsfree download tts" }]);
	assert.equal(r.provider.calls.length, 0);

	r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "ja" }] });
	await flush();
	assert.match((r.events[0] as { message: string }).message, /supports language "ja"/);

	r = rig();
	r.provider.throwNext = new Error("onnx exploded");
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "en" }] });
	await flush();
	assert.match((r.events[0] as { message: string }).message, /synthesis failed \(onnx exploded\)/);
});

test("player dying mid-job: one error, synthesis aborted, no finished", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "en" }, { text: "b", language: "en" }] });
	await flush();
	r.provider.pending[0]!.push(1);
	r.children[0]!.stderr.emit("data", Buffer.from("no such device"));
	r.children[0]!.emit("close", 1, null);
	await flush();
	assert.deepEqual(types(r), ["started", "error"]);
	assert.match((r.events[1] as { message: string }).message, /audio playback failed \(aplay exited with code 1: no such device\)/);
	assert.equal(r.provider.pending[0]!.signal.aborted, true);
	r.provider.pending[0]!.done();
	await flush();
	assert.deepEqual(types(r), ["started", "error"]);
});

test("empty/whitespace job finishes without spawning a player", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: " ", language: "en" }] });
	await flush();
	r.provider.pending[0]!.done();
	await flush();
	assert.deepEqual(types(r), ["chunk-done", "finished"]);
	assert.equal(r.children.length, 0);
});

test("synthesis runs ahead of playback only up to maxLeadSeconds", async () => {
	const r = rig({ maxLead: 2 });
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "en" }, { text: "b", language: "en" }] });
	await flush();
	r.provider.pending[0]!.push(5); // 5 s queued, 2 s allowed ahead
	r.provider.pending[0]!.done();
	await flush();
	assert.equal(r.provider.calls.length, 1, "waits: too much audio queued");
	r.clock.advance(3000);
	await flush();
	assert.equal(r.provider.calls.length, 2, "playback caught up, next chunk synthesized");
});

test("stats report first-audio latency, RTF, player and peak RSS", async () => {
	const r = rig();
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "en" }] });
	await flush();
	r.clock.advance(1200);
	r.provider.pending[0]!.push(2);
	r.provider.pending[0]!.done(); // synthMs = 200 for 2 s of audio
	await flush();
	r.children[0]!.emit("close", 0, null);
	await flush();
	const s = r.speaker.stats();
	assert.deepEqual(s.last, { firstAudioMs: 1200, audioSeconds: 2, synthSeconds: 0.2, rtf: 0.1 });
	assert.equal(s.player, "aplay");
	assert.match(formatSpeakerStats(s), /player: aplay .*first audio 1\.2 s, 2 s audio, RTF 0\.1 .*peak RSS 500 MB/);
});

test("controller + speaker: PTT during speech cancels playback, then the mic opens after the echo tail", async () => {
	const r = rig();
	const clock = r.clock;
	const listener = new FakeListener();
	const trigger = new FakeTrigger();
	const notes: string[] = [];
	const c = createController({
		listener, speaker: r.speaker, surface: new FakeSurface(), trigger, clock, autoSend: true, echoTailMs: 400,
		sink: { send: () => {}, paste: () => {}, notify: (m) => notes.push(m) },
	});
	c.enable();
	c.dispatch({ type: "agent-start" });
	c.dispatch({ type: "agent-end", reply: "Here is the answer." });
	await flush();
	assert.equal(c.state.phase, "speaking");
	r.provider.pending[0]!.push(1);
	trigger.press();
	assert.deepEqual(r.children[0]!.signals, ["SIGTERM"], "player killed on PTT");
	assert.equal(listener.calls.includes("start"), false, "mic stays closed during the echo tail");
	clock.advance(400);
	await flush();
	assert.equal(c.state.phase, "listening");
	assert.deepEqual(listener.calls, ["start"]);
});

test("controller + speaker: a TTS failure notifies once and returns to idle", async () => {
	const r = rig({ player: false });
	const notes: string[] = [];
	const c = createController({
		listener: new FakeListener(), speaker: r.speaker, surface: new FakeSurface(), trigger: new FakeTrigger(), clock: r.clock,
		autoSend: true, echoTailMs: 0,
		sink: { send: () => {}, paste: () => {}, notify: (m) => notes.push(m) },
	});
	c.enable();
	c.dispatch({ type: "agent-start" });
	c.dispatch({ type: "agent-end", reply: "Hello there." });
	await flush();
	assert.equal(c.state.phase, "idle");
	assert.equal(notes.length, 1);
	assert.match(notes[0]!, /no audio player found/);
});

// ---- ticket 09: per-language voice and provider routing inside the Speaker
test("voice is asked per chunk (language + chosen provider); preferred provider wins when ready and supporting", async () => {
	const alt = new FakeProvider();
	alt.name = "alt";
	alt.langs = ["fr", "de"];
	const asked: [string, string | undefined][] = [];
	const r = rig({
		extra: [alt],
		preferred: (l) => (l === "fr" ? "alt" : undefined),
		voice: (l, p) => (asked.push([l, p]), l === "en" ? 1 : 2),
	});
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "en", pauseAfterMs: 300 }, { text: "deux", language: "fr", pauseAfterMs: 300 }, { text: "drei", language: "de" }] });
	await flush();
	r.provider.pending[0]!.push(1);
	r.provider.pending[0]!.done();
	await flush();
	alt.pending[0]!.push(1);
	alt.pending[0]!.done();
	await flush();
	assert.deepEqual(asked, [["en", "fake"], ["fr", "alt"], ["de", "alt"]]);
	assert.equal(r.provider.calls[0]!.voice, 1);
	assert.equal(alt.calls[0]!.voice, 2);
	assert.equal(alt.calls[1]?.language, "de"); // fake does not support de, so the next chunk goes to alt
});

// ---- run-time fallback chain (ticket 10)

function fallbackRig(notices: string[], opts: { preferred?: string; rateB?: number } = {}) {
	const b = new FakeProvider();
	b.name = "fallback";
	const r = rig({ extra: [b], preferred: () => opts.preferred });
	// rig() builds its own Speaker without a notify hook: rebuild with one.
	const children: FakeChild[] = [];
	const events: SpeakerEvent[] = [];
	const clock = new FakeClock();
	const speaker = createTtsSpeaker({
		providers: [r.provider, b],
		preferredProvider: () => opts.preferred,
		clock,
		detectPlayer: () => detectPlayer({ path: "/bin", forced: "aplay", exists: () => true }),
		spawn: () => {
			const c = new FakeChild();
			children.push(c);
			return c as unknown as ChildLike;
		},
		voice: (_l, p) => (p === "fallback" ? 9 : 3),
		speed: () => 1,
		peakRssMb: () => 500,
		notify: (m) => notices.push(m),
	});
	speaker.subscribe((e) => events.push(e));
	return { a: r.provider, b, children, events, speaker };
}

test("fallback: the chosen provider throws before any audio -> the next ready supporter speaks, one notice, no error", async () => {
	const notices: string[] = [];
	const r = fallbackRig(notices);
	r.a.throwNext = new Error("onnx exploded");
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "fr" }, { text: "two", language: "fr" }] });
	await flush();
	assert.equal(r.b.calls.length, 1);
	assert.equal(r.b.calls[0]!.voice, 9, "voice is asked for the provider that actually speaks");
	r.b.pending[0]!.push(1);
	r.b.pending[0]!.done();
	await flush();
	assert.equal(r.a.calls.length, 1, "the failed provider is not retried for chunk 2 of the same job");
	assert.equal(r.b.calls.length, 2);
	r.b.pending[1]!.push(1);
	r.b.pending[1]!.done();
	await flush();
	r.children[0]!.emit("close", 0, null);
	await flush();
	assert.deepEqual(types({ events: r.events }), ["started", "chunk-done", "chunk-done", "finished"]);
	assert.equal(notices.length, 1);
	assert.match(notices[0]!, /fake failed for fr \(onnx exploded\); using fallback/);
	// next job: the notice is not repeated for the same pair
	r.speaker.speak({ id: 2, chunks: [{ text: "x", language: "fr" }] });
	await flush();
	r.b.pending[2]!.push(1);
	r.b.pending[2]!.done();
	await flush();
	assert.equal(notices.length, 1, "said once per session and pair");
	assert.match(formatSpeakerStats(r.speaker.stats()), /fallback: fake -> fallback/);
});

test("fallback: preferred provider not ready -> next ready one speaks with one notice naming the missing model", async () => {
	const notices: string[] = [];
	const r = fallbackRig(notices, { preferred: "fake" });
	r.a.ready = false;
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "fr" }] });
	await flush();
	assert.equal(r.a.calls.length, 0);
	assert.equal(r.b.calls.length, 1);
	assert.equal(notices.length, 1);
	assert.match(notices[0]!, /fake is not ready.*model missing.*using fallback/);
});

test("fallback: failure AFTER partial audio is an error (no duplicated speech), not a silent retry", async () => {
	const notices: string[] = [];
	const r = fallbackRig(notices);
	r.a.pending = [];
	r.a.synthesize = (_req, onChunk) => {
		onChunk({ samples: new Float32Array(1000).fill(0.5), sampleRate: RATE });
		return Promise.reject(new Error("died mid-chunk"));
	};
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "fr" }] });
	await flush();
	assert.equal(r.b.calls.length, 0);
	assert.equal(r.events.at(-1)?.type, "error");
	assert.match((r.events.at(-1) as { message: string }).message, /died mid-chunk/);
});

test("fallback: every provider fails -> one error listing each", async () => {
	const notices: string[] = [];
	const r = fallbackRig(notices);
	r.a.throwNext = new Error("A broke");
	r.b.throwNext = new Error("B broke");
	r.speaker.speak({ id: 1, chunks: [{ text: "x", language: "fr" }] });
	await flush();
	const errs = r.events.filter((e) => e.type === "error") as { message: string }[];
	assert.equal(errs.length, 1);
	assert.match(errs[0]!.message, /fake: A broke; fallback: B broke/);
});

test("mixed sample rates in one job are resampled to the player's rate (no pitch/speed change)", async () => {
	const notices: string[] = [];
	const r = fallbackRig(notices);
	r.b.langs = ["de"];
	r.b.synthesize = (_req, onChunk) => {
		onChunk({ samples: new Float32Array(500).fill(0.5), sampleRate: RATE / 2 }); // 1 s at half the rate
		return Promise.resolve({ audioSeconds: 1, synthMs: 10 });
	};
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "fr", pauseAfterMs: 0 }, { text: "b", language: "de" }] });
	await flush();
	r.a.pending[0]!.push(1);
	r.a.pending[0]!.done();
	await flush();
	assert.ok(Math.abs(r.children[0]!.bytes - 4000) <= 8, `2 s of s16le at ${RATE} Hz, got ${r.children[0]!.bytes} bytes`);
});

// ---- ticket 11: long-form output (tap + silent rendering)

test("output.tap receives every PCM block incl. the chunk silences, at the player's rate, while playing", async () => {
	const r = rig();
	const blocks: { len: number; rate: number }[] = [];
	r.speaker.speak({ id: 1, chunks: [{ text: "one", language: "en", pauseAfterMs: 300 }, { text: "two", language: "en" }], output: { tap: (pcm, rate) => blocks.push({ len: pcm.length, rate }) } });
	await flush();
	r.provider.pending[0]!.push(1);
	r.provider.pending[0]!.done();
	await flush();
	r.provider.pending[1]!.push(2);
	r.provider.pending[1]!.done();
	await flush();
	assert.deepEqual(blocks, [{ len: 2000, rate: RATE }, { len: 600, rate: RATE }, { len: 4000, rate: RATE }]);
	assert.equal(r.children[0]!.bytes, 6600, "playback unchanged");
});

test("play:false renders to the tap only: no player is detected or spawned, no throttle, finished without a player", async () => {
	const r = rig({ player: false, maxLead: 1 });
	let total = 0;
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "en", pauseAfterMs: 300 }, { text: "b", language: "en" }], output: { play: false, tap: (pcm) => void (total += pcm.length) } });
	await flush();
	assert.deepEqual(types(r), []);
	r.provider.pending[0]!.push(5); // 5 s queued ahead would throttle a playing job (maxLead 1 s)
	r.provider.pending[0]!.done();
	await flush();
	assert.equal(r.provider.calls.length, 2, "next chunk requested immediately");
	r.provider.pending[1]!.push(1);
	r.provider.pending[1]!.done();
	await flush();
	assert.deepEqual(types(r), ["started", "chunk-done", "chunk-done", "finished"]);
	assert.equal(r.children.length, 0);
	assert.equal(total, 10000 + 600 + 2000);
});

test("play:false cancel stops synthesis; the tap gets nothing more", async () => {
	const r = rig({ player: false });
	let total = 0;
	r.speaker.speak({ id: 1, chunks: [{ text: "a", language: "en" }, { text: "b", language: "en" }], output: { play: false, tap: (pcm) => void (total += pcm.length) } });
	await flush();
	r.provider.pending[0]!.push(1);
	r.speaker.cancel();
	r.provider.pending[0]!.push(1);
	await flush();
	assert.equal(total, 2000);
	assert.equal(r.provider.calls.length, 1);
	assert.deepEqual(types(r), ["started"]);
});
