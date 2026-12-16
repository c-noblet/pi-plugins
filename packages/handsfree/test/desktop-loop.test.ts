import { test } from "node:test";
import assert from "node:assert/strict";
import { createDesktopListener } from "../adapters/desktop/listener.ts";
import { createSilentSpeaker, createInertSurface } from "../adapters/desktop/index.ts";
import { createTerminalTrigger, type KeyLib } from "../adapters/desktop/trigger.ts";
import { createController } from "../core/controller.ts";
import { FakeMic, FakeStt } from "./desktop-fakes.ts";
import { FakeClock } from "./fakes.ts";

const lib: KeyLib = { matchesKey: (d, k) => d === k, isKeyRelease: () => false };
const tick = () => new Promise<void>((r) => setImmediate(r));

function rig(autoSend: boolean, stt = new FakeStt({ text: "list the files", language: "en" })) {
	const clock = new FakeClock();
	const mic = new FakeMic();
	const listener = createDesktopListener({ clock, openMic: async () => mic, getStt: async () => stt, warmupMs: 0 });
	const tr = createTerminalTrigger({ clock, getKey: () => "f9", getLib: () => lib, cancellable: () => c.state.phase === "listening" });
	const sent: string[] = [];
	const pasted: string[] = [];
	const notes: string[] = [];
	const c = createController({
		listener, speaker: createSilentSpeaker(), surface: createInertSurface(), trigger: tr.trigger, clock, autoSend,
		echoTailMs: 0,
		sink: { send: (t) => sent.push(t), paste: (t) => pasted.push(t), notify: (m) => notes.push(m) },
	});
	c.enable();
	return { c, tr, mic, clock, sent, pasted, notes, stt };
}

test("press -> speak -> VAD silence -> transcript is auto-sent, language recorded", async () => {
	const r = rig(true);
	r.tr.handleInput("f9");
	await tick();
	assert.equal(r.c.state.phase, "listening");
	r.mic.speak(1000);
	r.mic.emit("silence");
	await tick();
	assert.deepEqual(r.sent, ["list the files"]);
	assert.equal(r.c.language, "en");
	assert.equal(r.c.state.phase, "sent");
});

test("press, speak, press again (toggle) -> sent", async () => {
	const r = rig(true);
	r.tr.handleInput("f9");
	await tick();
	r.mic.speak(1000);
	r.clock.advance(400);
	r.tr.handleInput("f9");
	await tick();
	assert.deepEqual(r.sent, ["list the files"]);
});

test("paste mode puts the transcript in the editor and sends nothing", async () => {
	const r = rig(false);
	r.tr.handleInput("f9");
	await tick();
	r.mic.speak(1000);
	r.mic.emit("silence");
	await tick();
	assert.deepEqual(r.pasted, ["list the files"]);
	assert.deepEqual(r.sent, []);
	assert.equal(r.c.state.phase, "idle");
});

test("escape cancels: nothing sent, back to idle, STT untouched", async () => {
	const r = rig(true);
	r.tr.handleInput("f9");
	await tick();
	r.mic.speak(1000);
	assert.deepEqual(r.tr.handleInput("escape"), { consume: true });
	await tick();
	assert.deepEqual(r.sent, []);
	assert.equal(r.c.state.phase, "idle");
	assert.equal(r.stt.calls.length, 0);
});

test("hallucinated transcript returns to idle without sending", async () => {
	const r = rig(true, new FakeStt({ text: "Thank you.", language: "en" }));
	r.tr.handleInput("f9");
	await tick();
	r.mic.speak(1000);
	r.mic.emit("silence");
	await tick();
	assert.deepEqual(r.sent, []);
	assert.equal(r.c.state.phase, "idle");
});

test("stt failure: one error notification, then idle and usable again", async () => {
	const stt = new FakeStt(new Error("boom"));
	const r = rig(true, stt);
	r.tr.handleInput("f9");
	await tick();
	r.mic.speak(1000);
	r.mic.emit("silence");
	await tick();
	assert.equal(r.notes.length, 1);
	assert.match(r.notes[0]!, /transcription failed: boom/);
	assert.equal(r.c.state.phase, "idle");
	stt.result = { text: "ok now", language: "en" };
	r.clock.advance(400);
	r.tr.handleInput("f9");
	await tick();
	assert.equal(r.c.state.phase, "listening");
});

test("model missing: ONE clear message, back to idle, no mic opened (no wedge)", async () => {
	const clock = new FakeClock();
	let opened = 0;
	const listener = createDesktopListener({
		clock,
		openMic: async () => (opened++, new FakeMic()),
		getStt: async () => new FakeStt(),
		preflight: () => {
			throw new Error("handsfree: Whisper model not found in /nope. Run /handsfree download");
		},
	});
	const tr = createTerminalTrigger({ clock, getKey: () => "f9", getLib: () => lib, cancellable: () => false });
	const notes: string[] = [];
	const c = createController({
		listener, speaker: createSilentSpeaker(), surface: createInertSurface(), trigger: tr.trigger, clock, echoTailMs: 0,
		sink: { send() {}, paste() {}, notify: (m) => notes.push(m) },
	});
	c.enable();
	tr.handleInput("f9");
	await tick();
	assert.equal(notes.length, 1);
	assert.match(notes[0]!, /Run \/handsfree download/);
	assert.equal(c.state.phase, "idle");
	assert.equal(opened, 0);
});
