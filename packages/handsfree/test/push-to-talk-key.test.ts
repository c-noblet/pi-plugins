import { test } from "node:test";
import assert from "node:assert/strict";
import { checkToggleKey, normalizeKey } from "../push-to-talk-key.ts";

const bindings = {
	"app.interrupt": "escape",
	"app.model.select": ["ctrl+l"],
	"app.session.tree": "ctrl+shift+t",
	"tui.editor.cursorUp": ["up", "ctrl+p"],
};

test("normalizeKey canonicalises modifiers, aliases and case", () => {
	assert.equal(normalizeKey(" F9 "), "f9");
	assert.equal(normalizeKey("Control+Shift+M"), "ctrl+shift+m");
	assert.equal(normalizeKey("shift+ctrl+m"), "ctrl+shift+m");
	assert.equal(normalizeKey("alt+Esc"), "alt+escape");
	assert.equal(normalizeKey("cmd+k"), "super+k");
});

test("normalizeKey rejects junk", () => {
	for (const bad of ["", "ctrl+", "f21", "hyper+a", "ctrl+ctrl+a", "ctrl+foo", "ab", "+a"]) {
		assert.equal(normalizeKey(bad), undefined, bad);
	}
});

test("accepts a free F-key and a free ctrl combo", () => {
	assert.deepEqual(checkToggleKey("f9", bindings), { ok: true, key: "f9" });
	assert.deepEqual(checkToggleKey("Ctrl+G", bindings), { ok: true, key: "ctrl+g" });
});

test("refuses typing keys and escape", () => {
	for (const k of ["a", "space", "enter", "backspace", "shift+a", "up"]) {
		const r = checkToggleKey(k, bindings);
		assert.equal(r.ok, false, k);
	}
	const esc = checkToggleKey("escape", bindings);
	assert.equal(esc.ok, false);
});

test("refuses keys reserved by pi, naming the action; --force cannot override", () => {
	const r = checkToggleKey("ctrl+l", bindings, { force: true });
	assert.equal(r.ok, false);
	assert.match((r as { reason: string }).reason, /app\.model\.select/);
});

test("non-reserved built-in conflict: refused unless forced (then warns)", () => {
	const r = checkToggleKey("ctrl+shift+t", bindings);
	assert.equal(r.ok, false);
	assert.match((r as { reason: string }).reason, /app\.session\.tree.*--force/);
	const f = checkToggleKey("ctrl+shift+t", bindings, { force: true });
	assert.equal(f.ok, true);
	assert.match((f as { warning: string }).warning, /app\.session\.tree/);
});

test("invalid key text gives a helpful reason", () => {
	const r = checkToggleKey("banana", bindings);
	assert.equal(r.ok, false);
	assert.match((r as { reason: string }).reason, /not a valid key/);
});
