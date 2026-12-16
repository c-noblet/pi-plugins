import { test } from "node:test";
import assert from "node:assert/strict";
import { badge, createBadgeUpdater, STATUS_KEY } from "../footer.ts";
import { initialState, type Phase } from "../core/state-machine.ts";
import { createController } from "../core/controller.ts";
import { FakeClock, FakeListener, FakeSpeaker, FakeSurface, FakeTrigger } from "./fakes.ts";

test("badge per phase; disabled clears", () => {
	assert.equal(badge(initialState()), undefined);
	const phases: Phase[] = ["idle", "listening", "transcribing", "sent", "thinking", "speaking", "asking", "answering", "error"];
	for (const p of phases) assert.match(badge({ ...initialState(), phase: p })!, new RegExp(p));
});

test("badge follows controller transitions and /handsfree off clears it", () => {
	const calls: [string, string | undefined][] = [];
	const update = createBadgeUpdater((k, t) => void calls.push([k, t]));
	const trigger = new FakeTrigger();
	const listener = new FakeListener();
	const c = createController({
		listener, trigger, speaker: new FakeSpeaker(), surface: new FakeSurface(), clock: new FakeClock(),
		sink: { send() {}, paste() {}, notify() {} },
	});
	c.onState(update);
	c.enable();
	trigger.press();
	trigger.press();
	listener.say("hi");
	c.disable();
	assert.deepEqual(calls.map(([, t]) => t), ["🎙 idle", "🎙 listening", "🎙 transcribing", "🎙 sent", undefined]);
	assert.ok(calls.every(([k]) => k === STATUS_KEY));
});

test("updater skips duplicate texts", () => {
	let n = 0;
	const update = createBadgeUpdater(() => void n++);
	update({ ...initialState(), phase: "idle" });
	update({ ...initialState(), phase: "idle", mode: "full" });
	assert.equal(n, 1);
});
