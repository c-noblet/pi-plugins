import { test } from "node:test";
import assert from "node:assert/strict";
import { createUiTap } from "../adapters/desktop/ui-prompts/tap.ts";

function fakeUi() {
	const calls: unknown[][] = [];
	const ui = {
		select: async (...a: unknown[]) => (calls.push(["select", ...a]), "picked"),
		confirm: async (...a: unknown[]) => (calls.push(["confirm", ...a]), true),
		input: async (...a: unknown[]) => (calls.push(["input", ...a]), "typed"),
		notify: () => {},
	};
	return { ui, calls };
}

test("tap records select/confirm/input and passes calls and results through unchanged", async () => {
	const { ui, calls } = fakeUi();
	const orig = ui.confirm;
	const tap = createUiTap();
	assert.ok(tap.attach(ui));
	assert.notEqual(ui.confirm, orig);
	assert.equal(await ui.confirm("Allow?", "rm -rf x", { timeout: 5 }), true);
	assert.deepEqual(calls[0], ["confirm", "Allow?", "rm -rf x", { timeout: 5 }]);
	assert.equal(await ui.select("Pick", ["a", "b"]), "picked");
	assert.equal(await ui.input("Name?", "ph"), "typed");
	assert.deepEqual(tap.take("confirm", "Allow?"), { kind: "confirm", title: "Allow?", message: "rm -rf x" });
	assert.deepEqual(tap.take("select", "Pick"), { kind: "select", title: "Pick", options: ["a", "b"] });
	assert.deepEqual(tap.take("input", "Name?"), { kind: "input", title: "Name?", placeholder: "ph" });
	assert.equal(tap.take("input", "Name?"), undefined, "taken once");
});

test("take: kind and title must match, newest wins, stale entries expire", async () => {
	let t = 0;
	const { ui } = fakeUi();
	const tap = createUiTap(() => t);
	tap.attach(ui);
	await ui.confirm("A", "first");
	await ui.confirm("A", "second");
	assert.equal(tap.take("select", "A"), undefined);
	assert.equal(tap.take("confirm", "B"), undefined);
	assert.deepEqual(tap.take("confirm", "A"), { kind: "confirm", title: "A", message: "second" });
	assert.equal(tap.take("confirm", "A"), undefined, "the older same-title entry was dropped with it");
	await ui.confirm("C", "x");
	t = 5_000;
	assert.equal(tap.take("confirm", "C"), undefined);
	assert.equal(tap.take("confirm", undefined), undefined);
});

test("detach restores the originals; a second attach is idempotent", async () => {
	const { ui } = fakeUi();
	const orig = { select: ui.select, confirm: ui.confirm, input: ui.input };
	const tap = createUiTap();
	tap.attach(ui);
	const patched = ui.confirm;
	assert.ok(tap.attach(ui));
	assert.equal(ui.confirm, patched, "not double-wrapped");
	tap.detach();
	assert.deepEqual({ select: ui.select, confirm: ui.confirm, input: ui.input }, orig);
	assert.equal(tap.attached, false);
	tap.detach(); // safe twice
});

test("detach when somebody wrapped on top: their wrapper stays, ours turns into a pass-through", async () => {
	const { ui, calls } = fakeUi();
	const tap = createUiTap();
	tap.attach(ui);
	const ours = ui.confirm;
	const theirs = (...a: unknown[]) => (ours as (...x: unknown[]) => unknown)(...a);
	ui.confirm = theirs as typeof ui.confirm;
	tap.detach();
	assert.equal(ui.confirm, theirs);
	assert.equal(await ui.confirm("Allow?", "m"), true);
	assert.equal(calls.length, 1);
	assert.equal(tap.take("confirm", "Allow?"), undefined, "no longer recording");
});

test("errors from the original propagate untouched; recording problems never reach the caller", async () => {
	const ui = {
		confirm: () => Promise.reject(new Error("boom")),
		select: () => {
			throw new Error("sync boom");
		},
	};
	const tap = createUiTap();
	tap.attach(ui);
	await assert.rejects(() => ui.confirm(), /boom/);
	assert.throws(() => ui.select(), /sync boom/);
	await assert.rejects(() => (ui.confirm as (...a: unknown[]) => Promise<unknown>)(undefined, { toString() { throw new Error("x"); } }), /boom/);
});

test("frozen or empty ui objects cannot be tapped (reported, nothing thrown)", () => {
	const tap = createUiTap();
	assert.equal(tap.attach(undefined), false);
	assert.equal(tap.attach({}), false);
	assert.equal(tap.attach(Object.freeze({ confirm: async () => true })), false);
	assert.equal(tap.attached, false);
});
