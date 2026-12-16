import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState, reduce, type Effect, type LoopEvent, type LoopState, type Phase } from "../core/state-machine.ts";

const T = (text: string) => ({ type: "transcript", transcript: { text, language: "en", confidence: 0.9 } }) as const;
const st = (phase: Phase, over: Partial<LoopState> = {}): LoopState => ({ ...initialState(), phase, ...over });
const fx = (...types: Effect["type"][]) => types;

interface Row {
	name: string;
	from: LoopState;
	event: LoopEvent;
	to: Partial<LoopState> & { phase: Phase };
	effects: Effect["type"][];
}

const rows: Row[] = [
	// enable / disable
	{ name: "disabled --enable--> idle", from: st("disabled"), event: { type: "enable" }, to: { phase: "idle" }, effects: [] },
	{ name: "enable while idle is a no-op", from: st("idle"), event: { type: "enable" }, to: { phase: "idle" }, effects: [] },
	{ name: "disabled ignores press", from: st("disabled"), event: { type: "press" }, to: { phase: "disabled" }, effects: [] },
	{ name: "disabled ignores agent-end", from: st("disabled"), event: { type: "agent-end", reply: "hi" }, to: { phase: "disabled" }, effects: [] },
	// idle / listening
	{ name: "idle --PTT--> listening", from: st("idle"), event: { type: "press" }, to: { phase: "listening" }, effects: fx("start-listening") },
	{ name: "listening --PTT--> transcribing", from: st("listening"), event: { type: "press" }, to: { phase: "transcribing" }, effects: fx("stop-listening") },
	{ name: "listening --VAD silence--> transcribing", from: st("listening"), event: { type: "utterance-end" }, to: { phase: "transcribing" }, effects: [] },
	{ name: "listening --cancel--> idle", from: st("listening"), event: { type: "cancel" }, to: { phase: "idle" }, effects: fx("cancel-listening") },
	{ name: "transcribing --cancel--> idle", from: st("transcribing"), event: { type: "cancel" }, to: { phase: "idle" }, effects: fx("cancel-listening") },
	{ name: "transcribing ignores press", from: st("transcribing"), event: { type: "press" }, to: { phase: "transcribing" }, effects: [] },
	// transcripts
	{ name: "transcript ok auto-send --> sent", from: st("transcribing"), event: T("hello"), to: { phase: "sent" }, effects: fx("send-message") },
	{ name: "transcript ok paste mode --> idle", from: st("transcribing", { autoSend: false }), event: T("hello"), to: { phase: "idle" }, effects: fx("paste-text") },
	{ name: "empty transcript --> idle", from: st("transcribing"), event: T("   "), to: { phase: "idle" }, effects: [] },
	{ name: "transcript straight from listening (VAD) works", from: st("listening"), event: T("hi"), to: { phase: "sent" }, effects: fx("send-message") },
	{ name: "late transcript in idle is dropped", from: st("idle"), event: T("hi"), to: { phase: "idle" }, effects: [] },
	{ name: "discarded transcript --> idle", from: st("transcribing"), event: { type: "transcript-discarded" }, to: { phase: "idle" }, effects: [] },
	// sent / thinking
	{ name: "sent --agent start--> thinking", from: st("sent"), event: { type: "agent-start" }, to: { phase: "thinking" }, effects: [] },
	{ name: "sent --timeout--> idle", from: st("sent"), event: { type: "timeout", phase: "sent" }, to: { phase: "idle" }, effects: [] },
	{ name: "idle --agent start (typed prompt)--> thinking", from: st("idle"), event: { type: "agent-start" }, to: { phase: "thinking" }, effects: [] },
	{ name: "thinking --agent end--> speaking", from: st("thinking"), event: { type: "agent-end", reply: "Done." }, to: { phase: "speaking" }, effects: fx("speak-reply") },
	{ name: "thinking --agent end, mode off--> idle", from: st("thinking", { mode: "off" }), event: { type: "agent-end", reply: "Done." }, to: { phase: "idle" }, effects: [] },
	{ name: "thinking --agent end, nothing to say--> idle", from: st("thinking"), event: { type: "agent-end" }, to: { phase: "idle" }, effects: [] },
	{ name: "agent end while sent (fast run) speaks", from: st("sent"), event: { type: "agent-end", reply: "ok" }, to: { phase: "speaking" }, effects: fx("speak-reply") },
	{ name: "agent end while listening does not speak over the user", from: st("listening"), event: { type: "agent-end", reply: "ok" }, to: { phase: "listening" }, effects: [] },
	{ name: "thinking --PTT--> listening", from: st("thinking"), event: { type: "press" }, to: { phase: "listening" }, effects: fx("start-listening") },
	// speaking
	{ name: "speaking --finished--> idle", from: st("speaking"), event: { type: "speech-finished" }, to: { phase: "idle" }, effects: [] },
	{ name: "speaking --PTT--> cancel playback then listen", from: st("speaking"), event: { type: "press" }, to: { phase: "listening" }, effects: fx("cancel-speech", "start-listening") },
	{ name: "speaking --cancel--> idle", from: st("speaking"), event: { type: "cancel" }, to: { phase: "idle" }, effects: fx("cancel-speech") },
	{ name: "speaking --new agent run--> thinking", from: st("speaking"), event: { type: "agent-start" }, to: { phase: "thinking" }, effects: fx("cancel-speech") },
	{ name: "speaking --watchdog--> error", from: st("speaking"), event: { type: "timeout", phase: "speaking" }, to: { phase: "error" }, effects: fx("cancel-listening", "cancel-speech", "notify-error") },
	{ name: "stale timeout is ignored", from: st("idle"), event: { type: "timeout", phase: "speaking" }, to: { phase: "idle" }, effects: [] },
	// prompts
	{ name: "thinking --prompt opens--> asking", from: st("thinking"), event: { type: "prompt-open" }, to: { phase: "asking", retries: 0 }, effects: fx("speak-prompt") },
	{ name: "speaking --prompt opens--> asking (speech cancelled)", from: st("speaking"), event: { type: "prompt-open" }, to: { phase: "asking" }, effects: fx("cancel-speech", "speak-prompt") },
	{ name: "prompt while listening is left to keyboard", from: st("listening"), event: { type: "prompt-open" }, to: { phase: "listening" }, effects: [] },
	{ name: "asking --prompt read--> answering", from: st("asking"), event: { type: "speech-finished" }, to: { phase: "answering" }, effects: fx("start-listening") },
	{ name: "asking --PTT--> answering (skip reading)", from: st("asking"), event: { type: "press" }, to: { phase: "answering" }, effects: fx("cancel-speech", "start-listening") },
	{ name: "answering --PTT--> stop listening", from: st("answering"), event: { type: "press" }, to: { phase: "answering" }, effects: fx("stop-listening") },
	{ name: "answering transcript --> parse", from: st("answering"), event: T("two"), to: { phase: "answering" }, effects: fx("parse-answer") },
	{ name: "answering empty transcript counts as unclear", from: st("answering"), event: T(""), to: { phase: "asking", retries: 1 }, effects: fx("speak-prompt") },
	{ name: "answering --answer ok--> thinking", from: st("answering", { retries: 1 }), event: { type: "answer-ok" }, to: { phase: "thinking", retries: 0 }, effects: [] },
	{ name: "answering --destructive--> asking(confirm)", from: st("answering"), event: { type: "answer-needs-confirm" }, to: { phase: "asking", confirming: true }, effects: fx("speak-prompt") },
	{ name: "answering --unclear--> re-ask", from: st("answering"), event: { type: "answer-unclear" }, to: { phase: "asking", retries: 1 }, effects: fx("speak-prompt") },
	{ name: "answering --unclear, budget spent--> idle, keyboard", from: st("answering", { retries: 1 }), event: { type: "answer-unclear" }, to: { phase: "idle", retries: 0 }, effects: fx("cancel-listening", "give-up") },
	{ name: "answering --keyboard answered--> thinking", from: st("answering"), event: { type: "prompt-closed" }, to: { phase: "thinking" }, effects: fx("cancel-listening") },
	{ name: "asking --keyboard answered--> thinking", from: st("asking"), event: { type: "prompt-closed" }, to: { phase: "thinking" }, effects: fx("cancel-speech") },
	{ name: "answering --cancel--> idle, prompt released", from: st("answering"), event: { type: "cancel" }, to: { phase: "idle" }, effects: fx("cancel-listening", "release-prompt") },
	{ name: "answering --timeout--> idle, prompt left for keyboard", from: st("answering"), event: { type: "timeout", phase: "answering" }, to: { phase: "idle" }, effects: fx("cancel-listening", "give-up") },
	{ name: "discarded transcript while answering reopens mic", from: st("answering"), event: { type: "transcript-discarded" }, to: { phase: "answering" }, effects: fx("start-listening") },
	// errors
	{ name: "listening --error--> error", from: st("listening"), event: { type: "error", message: "mic busy" }, to: { phase: "error", error: "mic busy" }, effects: fx("cancel-listening", "cancel-speech", "notify-error") },
	{ name: "answering --error--> error, prompt released", from: st("answering"), event: { type: "error", message: "x" }, to: { phase: "error" }, effects: fx("cancel-listening", "cancel-speech", "release-prompt", "notify-error") },
	{ name: "transcribing --timeout--> error", from: st("transcribing"), event: { type: "timeout", phase: "transcribing" }, to: { phase: "error" }, effects: fx("cancel-listening", "cancel-speech", "notify-error") },
	{ name: "error --recovered--> idle", from: st("error", { error: "x" }), event: { type: "recovered" }, to: { phase: "idle", error: undefined }, effects: [] },
	{ name: "second error while in error notifies once", from: st("error"), event: { type: "error", message: "again" }, to: { phase: "error" }, effects: [] },
	{ name: "error phase ignores press", from: st("error"), event: { type: "press" }, to: { phase: "error" }, effects: [] },
];

for (const r of rows) {
	test(r.name, () => {
		const out = reduce(r.from, r.event);
		assert.equal(out.state.phase, r.to.phase);
		for (const [k, v] of Object.entries(r.to)) assert.deepEqual((out.state as unknown as Record<string, unknown>)[k], v, k);
		assert.deepEqual(out.effects.map((e) => e.type), r.effects);
	});
}

const phases: Phase[] = ["idle", "listening", "transcribing", "sent", "thinking", "speaking", "asking", "answering", "error"];
for (const p of phases) {
	test(`/handsfree off from ${p} --> disabled, cancels everything`, () => {
		const out = reduce(st(p), { type: "disable" });
		assert.equal(out.state.phase, "disabled");
		assert.deepEqual(out.effects.map((e) => e.type), ["cancel-listening", "cancel-speech", "release-prompt"]);
	});
}

test("disable when already disabled is a no-op", () => {
	assert.deepEqual(reduce(st("disabled"), { type: "disable" }).effects, []);
});

test("speak-reply and send-message carry their text", () => {
	assert.deepEqual(reduce(st("thinking"), { type: "agent-end", reply: " Done. " }).effects, [{ type: "speak-reply", text: "Done." }]);
	assert.deepEqual(reduce(st("transcribing"), T("hello")).effects, [{ type: "send-message", text: "hello" }]);
});

test("retry budget: maxRetries=3 allows two re-asks then gives up", () => {
	let s = st("answering", { maxRetries: 3 });
	s = reduce(s, { type: "answer-unclear" }).state;
	assert.equal(s.phase, "asking");
	s = reduce(s, { type: "speech-finished" }).state;
	s = reduce(s, { type: "answer-unclear" }).state;
	assert.equal(s.phase, "asking");
	s = reduce(s, { type: "speech-finished" }).state;
	const last = reduce(s, { type: "answer-unclear" });
	assert.equal(last.state.phase, "idle");
	assert.deepEqual(last.effects.filter((e) => e.type === "give-up"), [{ type: "give-up", decline: false }]);
});

test("give-up carries the decline setting (budget spent and answering timeout)", () => {
	const s = st("answering", { maxRetries: 1, declineOnGiveUp: true });
	assert.deepEqual(reduce(s, { type: "answer-unclear" }).effects.filter((e) => e.type === "give-up"), [{ type: "give-up", decline: true }]);
	assert.deepEqual(reduce(s, { type: "timeout", phase: "answering" }).effects.filter((e) => e.type === "give-up"), [{ type: "give-up", decline: true }]);
});

test("configure updates options without changing phase", () => {
	const out = reduce(st("listening"), { type: "configure", mode: "full", autoSend: false, maxRetries: 5 });
	assert.equal(out.state.phase, "listening");
	assert.deepEqual([out.state.mode, out.state.autoSend, out.state.maxRetries], ["full", false, 5]);
});

test("reducer does not mutate its input", () => {
	const s = Object.freeze(st("idle"));
	reduce(s, { type: "press" });
});

// ---- askAutoListen (ticket 07, open question 7)

test("askAutoListen=false: after the prompt is read the mic stays closed until PTT", () => {
	const s = st("asking", { askAutoListen: false });
	const out = reduce(s, { type: "speech-finished" });
	assert.equal(out.state.phase, "asking");
	assert.equal(out.state.awaitingKey, true);
	assert.deepEqual(out.effects, []);
	const pressed = reduce(out.state, { type: "press" });
	assert.equal(pressed.state.phase, "answering");
	assert.equal(pressed.state.awaitingKey, false);
	assert.deepEqual(pressed.effects.map((e) => e.type), ["cancel-speech", "start-listening"]);
});

test("askAutoListen=true (default) still opens the mic once the prompt is read", () => {
	assert.equal(initialState().askAutoListen, true);
	const out = reduce(st("asking"), { type: "speech-finished" });
	assert.equal(out.state.phase, "answering");
	assert.deepEqual(out.effects.map((e) => e.type), ["start-listening"]);
});

test("askAutoListen=false: waiting for the key times out into 'left for the keyboard', not an error", () => {
	const waiting = st("asking", { askAutoListen: false, awaitingKey: true });
	const out = reduce(waiting, { type: "timeout", phase: "asking" });
	assert.equal(out.state.phase, "idle");
	assert.deepEqual(out.effects.map((e) => e.type), ["cancel-speech", "give-up"]);
	// ...while a timeout during the read-aloud itself is still an error
	assert.equal(reduce(st("asking", { askAutoListen: false }), { type: "timeout", phase: "asking" }).state.phase, "error");
});

test("a re-ask under askAutoListen=false waits for the key again, and configure updates the flag", () => {
	let s = st("answering", { askAutoListen: false, maxRetries: 3 });
	s = reduce(s, { type: "answer-unclear" }).state;
	assert.equal(s.awaitingKey, false);
	s = reduce(s, { type: "speech-finished" }).state;
	assert.equal(s.awaitingKey, true);
	assert.equal(reduce(st("idle"), { type: "configure", askAutoListen: false }).state.askAutoListen, false);
});

test("keyboard answer / cancel while waiting for the key clears awaitingKey", () => {
	const waiting = st("asking", { awaitingKey: true });
	assert.equal(reduce(waiting, { type: "prompt-closed" }).state.awaitingKey, false);
	assert.equal(reduce(waiting, { type: "cancel" }).state.awaitingKey, false);
});
