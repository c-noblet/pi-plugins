import { test } from "node:test";
import assert from "node:assert/strict";
import { createTerminalTrigger, type KeyLib } from "../adapters/desktop/trigger.ts";
import { FakeClock } from "./fakes.ts";

// Fake terminal: data is a symbolic name; "release:<k>" are kitty release events.
const lib: KeyLib = {
	matchesKey: (data, key) => data.replace("release:", "") === key,
	isKeyRelease: (data) => data.startsWith("release:"),
};

function setup(opts: { cancellable?: boolean; lib?: KeyLib } = {}) {
	const clock = new FakeClock();
	let key = "f9";
	let cancellable = opts.cancellable ?? false;
	const t = createTerminalTrigger({ clock, getKey: () => key, getLib: () => opts.lib ?? lib, cancellable: () => cancellable });
	const events: string[] = [];
	t.trigger.subscribe((e) => events.push(e.type));
	return { t, clock, events, setKey: (k: string) => (key = k), setCancellable: (c: boolean) => (cancellable = c) };
}

test("toggle key emits press and is consumed; other keys pass through", () => {
	const s = setup();
	assert.deepEqual(s.t.handleInput("f9"), { consume: true });
	assert.equal(s.t.handleInput("a"), undefined);
	assert.deepEqual(s.events, ["press"]);
});

test("auto-repeat within the debounce window is one press, later press counts", () => {
	const s = setup();
	s.t.handleInput("f9");
	s.clock.advance(100);
	s.t.handleInput("f9");
	assert.deepEqual(s.events, ["press"]);
	s.clock.advance(300);
	s.t.handleInput("f9");
	assert.deepEqual(s.events, ["press", "press"]);
});

test("kitty release of the key is swallowed without a press", () => {
	const s = setup();
	assert.deepEqual(s.t.handleInput("release:f9"), { consume: true });
	assert.deepEqual(s.events, []);
});

test("key changes take effect live", () => {
	const s = setup();
	s.setKey("ctrl+g");
	assert.equal(s.t.handleInput("f9"), undefined);
	assert.deepEqual(s.t.handleInput("ctrl+g"), { consume: true });
	assert.deepEqual(s.events, ["press"]);
});

test("escape cancels only while cancellable, else passes through to pi", () => {
	const s = setup();
	assert.equal(s.t.handleInput("escape"), undefined);
	s.setCancellable(true);
	assert.deepEqual(s.t.handleInput("escape"), { consume: true });
	assert.deepEqual(s.events, ["cancel"]);
});

test("without the key lib loaded the hook ignores everything", () => {
	const clock = new FakeClock();
	const t = createTerminalTrigger({ clock, getKey: () => "f9", getLib: () => undefined, cancellable: () => true });
	assert.equal(t.handleInput("f9"), undefined);
});
