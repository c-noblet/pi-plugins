/**
 * The core loop scenarios (ticket 02, extended by 06/09/12). They run against any adapter set that can be driven
 * through a `CoreRig`: the fakes (controller.test.ts) and the Android adapters talking to the fake companion app
 * (android-contract.test.ts). The bodies are the same for both.
 */
import { test as baseTest } from "node:test";
import assert from "node:assert/strict";
import type { Controller, ControllerOptions } from "../core/controller.ts";
import type { AnswerParser, ListenerEvent, PromptDescriptor, SpeakChunk, SpeakerEvent } from "../core/types.ts";
import { flush, type FakeClock, type FakeSurface } from "./fakes.ts";

export interface CoreRig {
	c: Controller;
	clock: FakeClock;
	listener: {
		calls: string[];
		say(text: string, language?: string, confidence?: number): void;
		emit(e: ListenerEvent): void;
	};
	speaker: {
		jobs: { id: number; chunks: SpeakChunk[] }[];
		cancels: number;
		active: boolean;
		last: { id: number; chunks: SpeakChunk[] };
		finish(): void;
		fail(message: string): void;
		emit(e: SpeakerEvent): void;
	};
	trigger: { press(): void; cancel(): void };
	surface: FakeSurface;
	sent: string[];
	pasted: string[];
	notes: string[];
	phases: string[];
	/** Make the next `listener.start()` fail with `message` (a fake that throws; the phone reporting a mic error). */
	failListenerStart(message: string): void;
}

export type MakeRig = (over?: Partial<ControllerOptions>) => CoreRig;

export function defineCoreScenarios(rig: MakeRig, prefix = ""): void {
	const test = (name: string, fn: () => void | Promise<void>): void => void baseTest(`${prefix}${name}`, fn);
	const PROMPT: PromptDescriptor = {
		id: "p1", kind: "question", text: "Which one?",
		options: [{ label: "Alpha" }, { label: "Delete everything", destructive: true }],
	};
	
	test("press -> transcript -> auto-send -> agent end -> speak -> idle (no hardware)", () => {
		const r = rig();
		r.c.enable();
		assert.equal(r.c.state.phase, "idle");
	
		r.trigger.press();
		assert.equal(r.c.state.phase, "listening");
		assert.deepEqual(r.listener.calls, ["start"]);
	
		r.trigger.press(); // user ends the utterance
		assert.equal(r.c.state.phase, "transcribing");
		assert.deepEqual(r.listener.calls, ["start", "stop"]);
	
		r.listener.say("hello pi", "en");
		assert.deepEqual(r.sent, ["hello pi"]);
		assert.equal(r.c.state.phase, "sent");
	
		r.c.dispatch({ type: "agent-start" });
		assert.equal(r.c.state.phase, "thinking");
		r.c.dispatch({ type: "agent-end", reply: "All done." });
		assert.equal(r.c.state.phase, "speaking");
		assert.deepEqual(r.speaker.last.chunks, [{ text: "All done.", language: "en" }]);
	
		r.speaker.finish();
		assert.equal(r.c.state.phase, "idle");
		assert.deepEqual(r.phases, ["idle", "listening", "transcribing", "sent", "thinking", "speaking", "idle"]);
	});
	
	test("VAD silence ends the utterance without a second press", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.listener.emit({ type: "utterance-end" });
		assert.equal(r.c.state.phase, "transcribing");
		r.listener.say("hi");
		assert.deepEqual(r.sent, ["hi"]);
	});
	
	test("paste-for-review mode pastes instead of sending", () => {
		const r = rig({ autoSend: false });
		r.c.enable();
		r.trigger.press();
		r.trigger.press();
		r.listener.say("draft text");
		assert.deepEqual(r.pasted, ["draft text"]);
		assert.deepEqual(r.sent, []);
		assert.equal(r.c.state.phase, "idle");
	});
	
	test("cancel while listening discards capture, sends nothing", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.trigger.cancel();
		assert.equal(r.c.state.phase, "idle");
		assert.deepEqual(r.listener.calls, ["start", "cancel"]);
		r.listener.say("late"); // late transcript is dropped
		assert.deepEqual(r.sent, []);
	});
	
	test("mode off: no speech after agent end", () => {
		const r = rig({ mode: "off" });
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "text" });
		assert.equal(r.c.state.phase, "idle");
		assert.equal(r.speaker.jobs.length, 0);
	});
	
	test("empty speech plan goes straight back to idle", () => {
		const r = rig({ planSpeech: () => [] });
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "```code only```" });
		assert.equal(r.c.state.phase, "idle");
		assert.equal(r.speaker.jobs.length, 0);
	});
	
	test("PTT during speaking cancels playback, mic opens only after the echo tail", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "A long answer" });
		assert.equal(r.speaker.active, true);
	
		r.trigger.press();
		assert.equal(r.speaker.cancels, 1);
		assert.equal(r.c.state.phase, "listening");
		assert.deepEqual(r.listener.calls, []); // blind window: mic not open yet
		r.clock.advance(399);
		assert.deepEqual(r.listener.calls, []);
		r.clock.advance(1);
		assert.deepEqual(r.listener.calls, ["start"]);
	});
	
	test("pressing during the blind window cancels the pending open and returns to idle", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "x" });
		r.trigger.press(); // -> listening (pending)
		r.trigger.press(); // press again before the tail ends
		assert.equal(r.c.state.phase, "idle");
		r.clock.advance(1000);
		assert.deepEqual(r.listener.calls, []);
	});
	
	test("mic opens right after finish only once the tail has elapsed", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "x" });
		r.speaker.finish();
		r.clock.advance(100);
		r.trigger.press();
		assert.deepEqual(r.listener.calls, []);
		r.clock.advance(300);
		assert.deepEqual(r.listener.calls, ["start"]);
	});
	
	test("never speaks over an open mic; a capture opened after the tail is not discarded as echo", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "first" });
		r.trigger.press(); // interrupt: cancel, listen after the tail
		r.clock.advance(400);
		r.c.dispatch({ type: "agent-end", reply: "second run ended while I talk" });
		assert.equal(r.speaker.jobs.length, 1); // no second job over the open mic
		r.clock.advance(1_000);
		r.trigger.press();
		r.listener.say("my interruption");
		assert.deepEqual(r.sent, ["my interruption"]);
	});
	
	test("speaker error -> error state, notified once, back to idle", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "x" });
		r.speaker.fail("tts crashed");
		assert.deepEqual(r.notes, ["tts crashed"]);
		assert.equal(r.c.state.phase, "idle");
		assert.ok(r.phases.includes("error"));
	});
	
	test("listener error -> notify once -> idle", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.listener.emit({ type: "error", message: "mic busy" });
		assert.deepEqual(r.notes, ["mic busy"]);
		assert.equal(r.c.state.phase, "idle");
	});
	
	test("listener.start throwing is surfaced as an error", () => {
		const r = rig();
		r.failListenerStart("no mic");
		r.c.enable();
		r.trigger.press();
		assert.deepEqual(r.notes, ["no mic"]);
		assert.equal(r.c.state.phase, "idle");
	});
	
	test("late events from a cancelled speaker job are ignored", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "x" });
		const staleJob = r.speaker.last.id;
		r.trigger.cancel();
		assert.equal(r.c.state.phase, "idle");
		r.speaker.emit({ type: "error", jobId: staleJob, message: "late" });
		assert.deepEqual(r.notes, []);
	});
	
	test("watchdog: no agent start after sending returns to idle", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.trigger.press();
		r.listener.say("/compact");
		assert.equal(r.c.state.phase, "sent");
		r.clock.advance(10_000);
		assert.equal(r.c.state.phase, "idle");
	});
	
	test("watchdog: stuck transcription -> error, then idle", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.trigger.press();
		r.clock.advance(30_000);
		assert.equal(r.c.state.phase, "idle");
		assert.equal(r.notes.length, 1);
	});
	
	test("watchdog timers are cleared on leaving the phase", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.trigger.press();
		r.listener.say("x");
		r.c.dispatch({ type: "agent-start" }); // thinking has no watchdog
		assert.equal(r.clock.pending, 0);
	});
	
	// ---------------------------------------------------------------- prompts
	
	const accept = (answer: Parameters<AnswerParser>[0] extends never ? never : { kind: "options"; indices: number[] }): AnswerParser => () => ({ kind: "accept", answer });
	
	test("prompt is read aloud, mic opens, answer is injected, back to thinking", async () => {
		const r = rig({ parseAnswer: accept({ kind: "options", indices: [0] }) });
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		assert.equal(r.c.state.phase, "asking");
		assert.match(r.speaker.last.chunks[0]!.text, /Which one\?.*1\. Alpha.*2\. Delete everything/);
	
		r.speaker.finish();
		assert.equal(r.c.state.phase, "answering");
		r.clock.advance(400); // echo tail
		assert.deepEqual(r.listener.calls, ["start"]);
	
		r.listener.say("one");
		await flush();
		assert.deepEqual(r.surface.submitted, [{ id: "p1", answer: { kind: "options", indices: [0] } }]);
		assert.equal(r.c.state.phase, "thinking");
	});
	
	test("unclear answer is re-asked, then left to the keyboard after the retry budget", () => {
		const r = rig({ parseAnswer: () => ({ kind: "unclear" }), maxAnswerRetries: 2 });
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		r.speaker.finish();
		r.clock.advance(400);
		r.listener.say("mumble");
		assert.equal(r.c.state.phase, "asking"); // re-ask 1
		assert.equal(r.speaker.jobs.length, 2);
		r.speaker.finish();
		r.clock.advance(400);
		r.listener.say("mumble again");
		assert.equal(r.c.state.phase, "idle");
		assert.deepEqual(r.surface.released, ["p1"]);
		assert.deepEqual(r.surface.submitted, []); // never guessed
	});
	
	test("destructive option needs an explicit confirm phrase", async () => {
		const parse: AnswerParser = (t, _p, ctx) => {
			if (!ctx.confirming) return /delete/i.test(t.text) ? { kind: "needs-confirm" } : { kind: "unclear" };
			return t.text === "confirm delete" ? { kind: "accept", answer: { kind: "options", indices: [1] } } : { kind: "unclear" };
		};
		const r = rig({ parseAnswer: parse });
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		r.speaker.finish();
		r.clock.advance(400);
		r.listener.say("delete everything");
		assert.equal(r.c.state.phase, "asking");
		assert.equal(r.c.state.confirming, true);
		assert.match(r.speaker.last.chunks[0]!.text, /confirm/i);
		assert.deepEqual(r.surface.submitted, []);
	
		r.speaker.finish();
		r.clock.advance(400);
		r.listener.say("confirm delete");
		await flush();
		assert.equal(r.surface.submitted.length, 1);
		assert.equal(r.c.state.phase, "thinking");
	});
	
	test("keyboard answer closes the prompt: voice handling stops", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		r.speaker.finish();
		r.clock.advance(400);
		r.surface.emit({ type: "closed", id: "p1" });
		assert.equal(r.c.state.phase, "thinking");
		assert.deepEqual(r.listener.calls, ["start", "cancel"]);
	});
	
	test("a prompt opening while the user is listening is left to the keyboard", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.surface.emit({ type: "open", prompt: PROMPT });
		assert.equal(r.c.state.phase, "listening");
		assert.equal(r.speaker.jobs.length, 0);
	});
	
	test("submit failure -> error -> idle", async () => {
		const r = rig({ parseAnswer: accept({ kind: "options", indices: [0] }) });
		r.surface.failSubmit = true;
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		r.speaker.finish();
		r.clock.advance(400);
		r.listener.say("one");
		await flush();
		assert.equal(r.c.state.phase, "idle");
		assert.match(r.notes[0]!, /prompt gone/);
	});
	
	// ---------------------------------------------------------------- off from anywhere
	
	test("/handsfree off cancels everything: listening, speech and prompt handling", () => {
		const r = rig();
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.surface.emit({ type: "open", prompt: PROMPT });
		r.c.disable();
		assert.equal(r.c.state.phase, "disabled");
		assert.equal(r.speaker.cancels, 1);
		assert.deepEqual(r.surface.released, ["p1"]);
		r.trigger.press();
		assert.equal(r.c.state.phase, "disabled");
		assert.deepEqual(r.listener.calls, []);
	});
	
	test("disable while listening cancels the capture", () => {
		const r = rig();
		r.c.enable();
		r.trigger.press();
		r.c.disable();
		assert.deepEqual(r.listener.calls, ["start", "cancel"]);
		assert.equal(r.clock.pending, 0);
	});
	
	test("dispose unsubscribes from ports", () => {
		const r = rig();
		r.c.enable();
		r.c.dispose();
		r.trigger.press();
		assert.equal(r.c.state.phase, "disabled");
	});
	
	// ---- ticket 09: a forced language also governs the spoken prompt; auto follows the last transcript
	test("prompt is described in the forced language; with auto, in the language of the last transcript", () => {
		for (const [setting, expected] of [["fr", "fr"], ["auto", "de"], ["bogus", "de"]] as const) {
			const seen: string[] = [];
			const r = rig({
				languageSetting: () => setting,
				describePrompt: (p, { language }) => (seen.push(language), [{ text: p.text, language }]),
			});
			r.c.enable();
			r.trigger.press();
			r.trigger.press();
			r.listener.say("hallo pi", "de");
			r.surface.emit({ type: "open", prompt: PROMPT });
			assert.deepEqual(seen, [expected], setting);
		}
	});
	
	// ---- echo gate hardening (T12): interrupt ordering + latency on the fake clock
	
	function speaking(over: Parameters<MakeRig>[0] = {}) {
		const r = rig(over);
		r.c.enable();
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "A long answer" });
		assert.equal(r.speaker.active, true);
		return r;
	}
	
	test("interrupt latency (press -> mic open) equals the echo tail and is recorded", () => {
		const r = speaking();
		assert.deepEqual(r.c.interruptStats(), { count: 0, lastMs: undefined, maxMs: undefined });
		r.trigger.press();
		r.clock.advance(400);
		assert.deepEqual(r.listener.calls, ["start"]);
		assert.deepEqual(r.c.interruptStats(), { count: 1, lastMs: 400, maxMs: 400 });
	});
	
	test("headset (tail 0): interrupt opens the mic in the same tick, after the cancel", () => {
		const r = speaking({ echoTailMs: 0 });
		r.trigger.press();
		assert.equal(r.speaker.cancels, 1);
		assert.deepEqual(r.listener.calls, ["start"]); // no clock advance needed
		assert.equal(r.c.interruptStats().lastMs, 0);
	});
	
	test("changing the tail at run time applies to the next interrupt; max keeps the worst", () => {
		const r = speaking();
		r.trigger.press();
		r.clock.advance(400);
		r.listener.say("hello");
		r.c.configure({ echoTailMs: 150 });
		r.c.dispatch({ type: "agent-start" });
		r.c.dispatch({ type: "agent-end", reply: "again" });
		r.trigger.press();
		r.clock.advance(150);
		assert.deepEqual(r.c.interruptStats(), { count: 2, lastMs: 150, maxMs: 400 });
	});
	
	test("a press after speech ended is not an interrupt (the speaker was not active)", () => {
		const r = speaking();
		r.speaker.finish();
		r.clock.advance(400);
		r.trigger.press();
		assert.deepEqual(r.listener.calls, ["start"]);
		assert.equal(r.c.interruptStats().count, 0);
	});
	
	test("a second press inside the blind window aborts the interrupt: no sample recorded, mic never opens", () => {
		const r = speaking();
		r.trigger.press();
		r.clock.advance(200);
		r.trigger.press();
		r.clock.advance(1_000);
		assert.deepEqual(r.listener.calls, []);
		assert.equal(r.c.interruptStats().count, 0);
	});
	
	test("a transcript captured after an interrupt tail is delivered, not discarded", () => {
		const r = speaking();
		r.trigger.press();
		r.clock.advance(400);
		r.listener.say("stop, do something else");
		assert.deepEqual(r.sent, ["stop, do something else"]);
	});
}
