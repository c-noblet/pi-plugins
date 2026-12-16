import { test } from "node:test";
import assert from "node:assert/strict";
import { EchoGate } from "../core/echo-gate.ts";
import { FakeClock } from "./fakes.ts";

const mk = (tailMs = 400) => {
	const clock = new FakeClock();
	return { clock, gate: new EchoGate({ now: clock.now, tailMs }) };
};

test("mic may open immediately when nothing has played", () => {
	const { clock, gate } = mk();
	assert.equal(gate.micMayOpenAt(), clock.now());
});

test("mic may not open while the speaker is active", () => {
	const { clock, gate } = mk();
	gate.speakerStarted();
	assert.equal(gate.micMayOpenAt(), null);
	clock.advance(60_000);
	assert.equal(gate.micMayOpenAt(), null);
});

test("mic opens only after the tail once the speaker stops", () => {
	const { clock, gate } = mk(400);
	gate.speakerStarted();
	clock.advance(1_000);
	gate.speakerStopped();
	const stoppedAt = clock.now();
	assert.equal(gate.micMayOpenAt(), stoppedAt + 400);
	clock.advance(399);
	assert.equal(gate.micMayOpenAt(), stoppedAt + 400); // still in the future
	clock.advance(1);
	assert.equal(gate.micMayOpenAt(), clock.now()); // tail elapsed: open now
});

test("tail of 0 (headset) opens right away", () => {
	const { clock, gate } = mk(0);
	gate.speakerStarted();
	gate.speakerStopped();
	assert.equal(gate.micMayOpenAt(), clock.now());
});

test("speakerStopped is idempotent and speakerStarted does not double-open", () => {
	const { clock, gate } = mk(100);
	gate.speakerStarted();
	gate.speakerStarted();
	clock.advance(10);
	gate.speakerStopped();
	gate.speakerStopped();
	assert.equal(gate.speakerActive, false);
});

test("transcripts overlapping playback are tainted", () => {
	const { clock, gate } = mk(400);
	const t0 = clock.now();
	clock.advance(100);
	gate.speakerStarted(); // t0+100
	clock.advance(500);
	gate.speakerStopped(); // t0+600, tail until t0+1000
	assert.equal(gate.captureTainted(t0, t0 + 200), true); // ends during playback
	assert.equal(gate.captureTainted(t0 + 300, t0 + 700), true); // inside playback
	assert.equal(gate.captureTainted(t0 + 900, t0 + 1500), true); // starts inside the tail
});

test("transcripts entirely outside playback + tail are clean", () => {
	const { clock, gate } = mk(400);
	const t0 = clock.now();
	clock.advance(1000);
	gate.speakerStarted(); // t0+1000
	clock.advance(500);
	gate.speakerStopped(); // t0+1500, tail until t0+1900
	assert.equal(gate.captureTainted(t0, t0 + 900), false); // before playback
	assert.equal(gate.captureTainted(t0 + 1900, t0 + 3000), false); // exactly after tail
});

test("capture overlapping a still-active playback is tainted", () => {
	const { clock, gate } = mk();
	gate.speakerStarted();
	clock.advance(50);
	assert.equal(gate.captureTainted(clock.now() - 10, clock.now()), true);
});

test("tail can be reconfigured", () => {
	const { clock, gate } = mk(400);
	gate.speakerStarted();
	gate.speakerStopped();
	gate.setTailMs(0);
	assert.equal(gate.micMayOpenAt(), clock.now());
});

test("interrupt sequence: cancel ends the interval, mic opens exactly tail later, a capture starting then is clean", () => {
	const { clock, gate } = mk(400);
	gate.speakerStarted();
	clock.advance(2_000);
	gate.speakerStopped(); // PTT cancel
	const at = gate.micMayOpenAt()!;
	assert.equal(at, clock.now() + 400);
	clock.advance(400);
	assert.equal(gate.captureTainted(at, at + 1_000), false);
	assert.equal(gate.captureTainted(at - 1, at + 1_000), true); // one ms early would have been echo
});

test("back-to-back jobs: the tail follows the last stop; earlier intervals still taint their own span", () => {
	const { clock, gate } = mk(400);
	const t0 = clock.now();
	gate.speakerStarted();
	clock.advance(500);
	gate.speakerStopped(); // t0+500
	clock.advance(100);
	gate.speakerStarted(); // t0+600 (next chunk job)
	assert.equal(gate.micMayOpenAt(), null);
	clock.advance(500);
	gate.speakerStopped(); // t0+1100
	assert.equal(gate.micMayOpenAt(), t0 + 1500);
	assert.equal(gate.captureTainted(t0 + 520, t0 + 580), true); // in the first tail
});

test("headset tail 0: a capture starting exactly when playback stops is clean, one overlapping is not", () => {
	const { clock, gate } = mk(0);
	const t0 = clock.now();
	gate.speakerStarted();
	clock.advance(300);
	gate.speakerStopped();
	assert.equal(gate.captureTainted(t0 + 300, t0 + 900), false);
	assert.equal(gate.captureTainted(t0 + 299, t0 + 900), true);
});

test("history is bounded and recent intervals survive pruning", () => {
	const { clock, gate } = mk(400);
	for (let i = 0; i < 100; i++) {
		gate.speakerStarted();
		clock.advance(10);
		gate.speakerStopped();
		clock.advance(1_000);
	}
	assert.equal(gate.captureTainted(clock.now() - 1_100, clock.now() - 1_000), true);
});
