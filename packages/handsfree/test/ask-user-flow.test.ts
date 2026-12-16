/**
 * Scenario tests: real controller + real answer session + the real ask-user surface, with fake audio ports, a
 * fake rpiv event bus and a fake "dialog" that records the injected keys. Nothing needs a mic, a speaker or pi.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createController, type Controller } from "../core/controller.ts";
import { createAnswerSession } from "../core/answer/session.ts";
import { createAskUserSurface, ASK_USER_BLOCKED_EVENT, ASK_USER_PROMPT_EVENT } from "../adapters/desktop/ask-user/surface.ts";
import { KEY } from "../adapters/desktop/ask-user/keys.ts";
import { FakeClock, FakeListener, FakeSpeaker, FakeTrigger, flush } from "./fakes.ts";

const Q1 = { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "", hasPreview: false }, { label: "Green", description: "", hasPreview: false }, { label: "Blue", description: "", hasPreview: false }] };
const QDEL = { question: "How to clean up?", header: "Cleanup", multiSelect: false, options: [{ label: "Delete everything", description: "", hasPreview: false }, { label: "Keep", description: "", hasPreview: false }] };
const Q2 = { question: "Which toppings?", header: "Toppings", multiSelect: true, options: [{ label: "Ham", description: "", hasPreview: false }, { label: "Cheese", description: "", hasPreview: false }] };

function rig(over: { askAutoListen?: boolean } = {}) {
	const clock = new FakeClock();
	const handlers = new Map<string, ((p: unknown) => void)[]>();
	const emit = (ch: string, p: unknown): void => void (handlers.get(ch) ?? []).forEach((h) => h(p));
	const injected: string[] = [];
	let closesAfter = 0;
	let surface!: ReturnType<typeof createAskUserSurface>;
	const listener = new FakeListener();
	const speaker = new FakeSpeaker();
	const trigger = new FakeTrigger();
	const notes: string[] = [];
	surface = createAskUserSurface({
		events: { on: (ch, h) => (handlers.set(ch, [...(handlers.get(ch) ?? []), h]), () => {}) },
		clock,
		inject: (d) => {
			injected.push(d);
			surface.noteInput(d);
			if ((d === KEY.enter || d === KEY.escape) && closesAfter > 0 && --closesAfter === 0) queueMicrotask(() => emit(ASK_USER_BLOCKED_EVENT, { active: false }));
		},
		capability: () => ({ ok: true, freeText: true }),
	});
	const answers = createAnswerSession({ now: clock.now });
	const c: Controller = createController({
		listener, speaker, trigger, surface, clock,
		sink: { send: () => {}, paste: () => {}, notify: (m) => void notes.push(m) },
		parseAnswer: answers.parseAnswer,
		describePrompt: answers.describePrompt,
		askAutoListen: over.askAutoListen,
		echoTailMs: 0,
	});
	c.enable();
	const phases: string[] = [];
	c.onState((s, p) => s.phase !== p.phase && phases.push(s.phase));
	const settle = async (ms = 400): Promise<void> => {
		for (let i = 0; i < ms / 10; i++) {
			await flush();
			clock.advance(10);
		}
		await flush();
	};
	const ask = (questions: unknown[], enters: number): void => {
		closesAfter = enters;
		c.dispatch({ type: "agent-start" });
		emit(ASK_USER_PROMPT_EVENT, { questions });
		emit(ASK_USER_BLOCKED_EVENT, { active: true });
	};
	return { surface, c, clock, listener, speaker, trigger, injected, notes, phases, settle, ask, emit };
}

test("single question: read aloud, mic auto-opens, 'two' answers, pi gets the keys a keyboard user would press", async () => {
	const r = rig();
	r.ask([Q1], 1);
	assert.equal(r.c.state.phase, "asking");
	const spoken = r.speaker.last.chunks.map((x) => x.text).join(" ");
	assert.match(spoken, /Which colour\?/);
	assert.match(spoken, /Option 1: Red/);
	assert.match(spoken, /Option 3: Blue/);
	r.speaker.finish();
	assert.equal(r.c.state.phase, "answering");
	assert.deepEqual(r.listener.calls, ["start"], "mic opened once, automatically");
	r.listener.say("two");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.down, KEY.enter]);
	assert.equal(r.c.state.phase, "thinking");
	assert.deepEqual(r.notes, []);
});

test("option by name", async () => {
	const r = rig();
	r.ask([Q1], 1);
	r.speaker.finish();
	r.listener.say("the blue one");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.down, KEY.down, KEY.enter]);
});

test("multi-select by voice: 'one and two' toggles both rows then Next", async () => {
	const r = rig();
	r.ask([Q2], 1);
	r.speaker.finish();
	r.listener.say("one and two");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.space, KEY.down, KEY.space, KEY.down, KEY.down, KEY.enter]);
});

test("free text: 'something else: mauve' is typed into the Type something row", async () => {
	const r = rig();
	r.ask([Q1], 1);
	r.speaker.finish();
	r.listener.say("something else: mauve");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.down, KEY.down, KEY.down, "m", "a", "u", "v", "e", KEY.enter]);
});

test("multi-question dialog advances question by question, then submits", async () => {
	const r = rig();
	r.ask([Q1, Q2], 3);
	r.speaker.finish();
	r.listener.say("one");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.enter]);
	assert.equal(r.c.state.phase, "asking", "second question is being read");
	assert.match(r.speaker.last.chunks.map((x) => x.text).join(" "), /Which toppings\?/);
	r.speaker.finish();
	r.listener.say("two");
	await r.settle();
	assert.deepEqual(r.injected.slice(1), [KEY.down, KEY.space, KEY.down, KEY.down, KEY.enter, KEY.enter]);
	assert.equal(r.c.state.phase, "thinking");
});

test("destructive option needs the spoken confirmation before any key is sent", async () => {
	const r = rig();
	r.ask([QDEL], 1);
	r.speaker.finish();
	r.listener.say("one");
	await r.settle();
	assert.deepEqual(r.injected, [], "nothing injected on the first answer");
	assert.equal(r.c.state.phase, "asking");
	r.speaker.finish();
	r.listener.say("confirm delete");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.enter]);
});

test("a keypress while the mic is open cancels voice handling cleanly: mic closed, dialog untouched, no later questions", async () => {
	const r = rig();
	r.ask([Q1, Q2], 3);
	r.speaker.finish();
	assert.equal(r.c.state.phase, "answering");
	r.surface.noteInput("\x1b[B"); // the user pressed Down on the real keyboard
	assert.equal(r.c.state.phase, "thinking");
	assert.deepEqual(r.listener.calls, ["start", "cancel"]);
	r.listener.say("one"); // a late transcript must not be acted on
	await r.settle(1000);
	assert.deepEqual(r.injected, []);
	assert.equal(r.speaker.jobs.length, 1, "the second question is not read aloud");
	assert.equal(r.c.state.phase, "thinking");
});

test("a keypress while the question is being read stops the speech", async () => {
	const r = rig();
	r.ask([Q1], 1);
	assert.equal(r.speaker.active, true);
	r.surface.noteInput("x");
	assert.equal(r.speaker.active, false);
	assert.equal(r.c.state.phase, "thinking");
	assert.deepEqual(r.listener.calls, [], "the mic never opened");
});

test("prompt closes by other means (keyboard answer / Esc / timeout): no stuck mic or speech", async () => {
	const r = rig();
	r.ask([Q1], 0);
	r.speaker.finish();
	assert.equal(r.c.state.phase, "answering");
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	assert.equal(r.c.state.phase, "thinking");
	assert.deepEqual(r.listener.calls, ["start", "cancel"]);
	// and while still reading
	const r2 = rig();
	r2.ask([Q1], 0);
	r2.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	assert.equal(r2.speaker.active, false);
	assert.equal(r2.c.state.phase, "thinking");
});

test("PTT while the question is read skips the rest of the reading and opens the mic", () => {
	const r = rig();
	r.ask([Q1], 1);
	r.trigger.press();
	assert.equal(r.c.state.phase, "answering");
	assert.equal(r.speaker.active, false);
	assert.deepEqual(r.listener.calls, ["start"]);
});

test("askAutoListen=false: the mic stays closed after reading until PTT is pressed", async () => {
	const r = rig({ askAutoListen: false });
	r.ask([Q1], 1);
	r.speaker.finish();
	assert.equal(r.c.state.phase, "asking");
	assert.deepEqual(r.listener.calls, []);
	r.trigger.press();
	assert.equal(r.c.state.phase, "answering");
	r.listener.say("three");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.down, KEY.down, KEY.enter]);
});

test("unclear answers are re-asked, then the question is left for the keyboard (never a guess)", async () => {
	const r = rig();
	r.ask([Q1], 1);
	r.speaker.finish();
	r.listener.say("banana");
	await r.settle();
	assert.equal(r.c.state.phase, "asking");
	r.speaker.finish();
	r.listener.say("what");
	await r.settle();
	assert.equal(r.c.state.phase, "idle");
	assert.deepEqual(r.injected, []);
	assert.ok(r.notes.some((n) => /keyboard/.test(n)));
});

test("voice 'cancel' sends Escape", async () => {
	const r = rig();
	r.ask([Q1], 1);
	r.speaker.finish();
	r.listener.say("cancel");
	await r.settle();
	assert.deepEqual(r.injected, [KEY.escape]);
});

test("without rpiv-ask-user-question (no events) handsfree does nothing for prompts", () => {
	const r = rig();
	r.c.dispatch({ type: "agent-start" });
	assert.equal(r.c.state.phase, "thinking");
	assert.equal(r.speaker.jobs.length, 0);
});
