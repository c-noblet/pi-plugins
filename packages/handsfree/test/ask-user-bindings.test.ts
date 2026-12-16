import { test } from "node:test";
import assert from "node:assert/strict";
import { checkInjectable } from "../adapters/desktop/ask-user/bindings.ts";

const DEFAULTS = {
	"tui.select.down": "down",
	"tui.select.confirm": "enter",
	"tui.input.submit": "enter",
	"tui.select.cancel": ["escape", "ctrl+c"],
	"tui.input.newLine": ["shift+enter", "ctrl+j"],
};

test("pi's default bindings allow injection, free text included", () => {
	assert.deepEqual(checkInjectable(DEFAULTS), { ok: true, freeText: true });
});

test("unavailable bindings ({}) are treated as the defaults (we cannot know better)", () => {
	assert.deepEqual(checkInjectable({}), { ok: true, freeText: true });
});

test("a remapped Down / confirm / cancel key disables voice answering with a reason", () => {
	const r1 = checkInjectable({ ...DEFAULTS, "tui.select.down": "ctrl+n" });
	assert.equal(r1.ok, false);
	assert.match((r1 as { reason: string }).reason, /tui\.select\.down/);
	assert.equal(checkInjectable({ ...DEFAULTS, "tui.select.confirm": "ctrl+m", "tui.input.submit": "ctrl+enter" }).ok, false);
	assert.equal(checkInjectable({ ...DEFAULTS, "tui.select.cancel": "ctrl+c" }).ok, false);
});

test("an extra binding next to the default is fine", () => {
	assert.equal(checkInjectable({ ...DEFAULTS, "tui.select.down": ["down", "ctrl+n"] }).ok, true);
});

test("Enter bound to newline (slack-style) keeps option answers but disables free text", () => {
	assert.deepEqual(checkInjectable({ ...DEFAULTS, "tui.input.newLine": ["enter"], "tui.input.submit": "ctrl+enter" }), { ok: true, freeText: false });
});
