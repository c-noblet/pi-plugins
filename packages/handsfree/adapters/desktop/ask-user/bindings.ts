/**
 * Are pi's keybindings compatible with the default keys the injector sends? (pure)
 *
 * The injector sends Down / Space / Enter / Escape. If the user remapped the select actions, those bytes would
 * not mean what we think, so voice answering is switched off for the session (the keyboard is unaffected).
 * `bindings` is pi-tui's `getResolvedBindings()`; an action missing from it is assumed to have its default key
 * (the lookup can fail, e.g. in tests, and then we cannot know better).
 */
import type { Bindings } from "../../../push-to-talk-key.ts";

export type Injectable = { ok: true; freeText: boolean } | { ok: false; reason: string };

function keysOf(b: Bindings, action: string, fallback: string[]): string[] {
	const v = b[action];
	if (v === undefined) return fallback;
	return (Array.isArray(v) ? v : [v]).map((k) => k.toLowerCase());
}

export function checkInjectable(b: Bindings): Injectable {
	if (!keysOf(b, "tui.select.down", ["down"]).includes("down")) {
		return { ok: false, reason: "tui.select.down no longer includes the Down arrow" };
	}
	const confirm = [...keysOf(b, "tui.select.confirm", ["enter"]), ...keysOf(b, "tui.input.submit", ["enter"])];
	if (!confirm.includes("enter")) return { ok: false, reason: "neither tui.select.confirm nor tui.input.submit includes Enter" };
	if (!keysOf(b, "tui.select.cancel", ["escape"]).includes("escape")) {
		return { ok: false, reason: "tui.select.cancel no longer includes Escape" };
	}
	return { ok: true, freeText: !keysOf(b, "tui.input.newLine", []).includes("enter") };
}
