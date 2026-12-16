import { test } from "node:test";
import assert from "node:assert/strict";
import { createSimAdapters } from "../adapters/sim.ts";
import { createController } from "../core/controller.ts";
import { FakeClock, flush } from "./fakes.ts";

function rig() {
	const clock = new FakeClock();
	const said: string[] = [];
	const sent: string[] = [];
	const sim = createSimAdapters(clock, (m) => void said.push(m), 1500);
	const c = createController({
		...sim, clock, sink: { send: (t) => void sent.push(t), paste() {}, notify() {} }, parseAnswer: sim.parseAnswer,
	});
	c.enable();
	return { sim, c, clock, said, sent };
}

test("sim drives a full exchange", () => {
	const { sim, c, clock, said, sent } = rig();
	sim.command("press");
	assert.equal(c.state.phase, "listening");
	sim.command("say hello world");
	assert.deepEqual(sent, ["hello world"]);
	c.dispatch({ type: "agent-start" });
	c.dispatch({ type: "agent-end", reply: "Hi!" });
	assert.equal(c.state.phase, "speaking");
	assert.ok(said.some((m) => m.includes("Hi!")));
	clock.advance(1500); // auto-finish
	assert.equal(c.state.phase, "idle");
});

test("sim: say without an open mic is refused", () => {
	const { sim } = rig();
	assert.match(sim.command("say x"), /not open/);
});

test("sim prompt answered by number", async () => {
	const { sim, c, clock, said } = rig();
	c.dispatch({ type: "agent-start" });
	sim.command("prompt Pick one | red | blue");
	assert.equal(c.state.phase, "asking");
	sim.command("finish");
	clock.advance(400);
	sim.command("say 2");
	await flush();
	assert.equal(c.state.phase, "thinking");
	assert.ok(said.some((m) => m.includes('"indices":[1]')));
});

test("sim: unknown verb prints usage", () => {
	assert.match(rig().sim.command("wat"), /sim commands/);
});
