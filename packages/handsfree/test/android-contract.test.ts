/**
 * Contract: the core scenario suite (test/core-scenarios.ts, the same bodies controller.test.ts runs against the
 * fakes) passes against the Android adapters talking to the fake companion app through the bridge protocol. The link
 * is in-memory and synchronous so the scenarios stay synchronous; real sockets are in android-bridge.test.ts.
 */
import { createController, type Controller, type Sink } from "../core/controller.ts";
import { createAndroidAdapters } from "../adapters/android/index.ts";
import { memoryConnect } from "../adapters/android/link.ts";
import { createFakeCompanion } from "../scripts/fake-companion.ts";
import { defineCoreScenarios, type MakeRig } from "./core-scenarios.ts";
import { FakeClock, FakeSurface } from "./fakes.ts";

const rig: MakeRig = (over = {}) => {
	const clock = new FakeClock();
	const companion = createFakeCompanion({ token: "t0k3n" });
	const surface = new FakeSurface();
	const android = createAndroidAdapters({ clock, connect: memoryConnect(companion.acceptor), token: "t0k3n", surface });
	const sent: string[] = [];
	const pasted: string[] = [];
	const notes: string[] = [];
	const sink: Sink = {
		send: (t) => void sent.push(t),
		paste: (t) => void pasted.push(t),
		notify: (m) => void notes.push(m),
	};
	const c: Controller = createController({
		listener: android.listener,
		speaker: android.speaker,
		trigger: android.trigger,
		surface: android.surface,
		clock,
		sink,
		echoTailMs: 400,
		...over,
	});
	const phases: string[] = [];
	c.onState((s, p) => {
		if (s.phase !== p.phase) phases.push(s.phase);
	});
	return {
		c,
		clock,
		listener: companion.listener,
		speaker: companion.speaker,
		trigger: companion.trigger,
		surface,
		sent,
		pasted,
		notes,
		phases,
		// The phone reports a mic error in answer to the open request.
		failListenerStart: (message) => companion.listener.failNextStart(message),
	};
};
defineCoreScenarios(rig, "android bridge: ");
