import { createController, type Controller, type Sink } from "../core/controller.ts";
import { defineCoreScenarios, type CoreRig, type MakeRig } from "./core-scenarios.ts";
import { FakeClock, FakeListener, FakeSpeaker, FakeSurface, FakeTrigger } from "./fakes.ts";

const rig: MakeRig = (over = {}) => {
	const clock = new FakeClock();
	const listener = new FakeListener();
	const speaker = new FakeSpeaker();
	const trigger = new FakeTrigger();
	const surface = new FakeSurface();
	const sent: string[] = [];
	const pasted: string[] = [];
	const notes: string[] = [];
	const sink: Sink = {
		send: (t) => void sent.push(t),
		paste: (t) => void pasted.push(t),
		notify: (m) => void notes.push(m),
	};
	const c: Controller = createController({ listener, speaker, trigger, surface, clock, sink, echoTailMs: 400, ...over });
	const phases: string[] = [];
	c.onState((s, p) => {
		if (s.phase !== p.phase) phases.push(s.phase);
	});
	const failListenerStart: CoreRig["failListenerStart"] = (message) => {
		listener.start = () => {
			throw new Error(message);
		};
	};
	return { c, clock, listener, speaker, trigger, surface, sent, pasted, notes, phases, failListenerStart };
};

defineCoreScenarios(rig);
