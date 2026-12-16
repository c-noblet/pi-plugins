/**
 * Pure helpers for the push-to-talk key: normalisation, safety rules and conflict checks against pi's
 * keybindings. No pi imports; the caller passes the resolved bindings (action id -> key(s)).
 */

/** Editor-global actions pi itself refuses extension shortcuts for (mirrors pi's runner.js list, 1.1.0). */
export const RESERVED_ACTIONS: readonly string[] = [
	"app.interrupt", "app.clear", "app.exit", "app.suspend", "app.thinking.cycle", "app.model.cycleForward",
	"app.model.cycleBackward", "app.model.select", "app.tools.expand", "app.thinking.toggle", "app.editor.external",
	"app.message.copy", "app.message.followUp", "tui.input.submit", "tui.select.confirm", "tui.select.cancel",
	"tui.input.copy", "tui.editor.deleteToLineEnd",
];

export type Bindings = Record<string, string | string[] | undefined>;

const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
const NAMED = new Set([
	"escape", "enter", "tab", "space", "backspace", "delete", "insert", "clear", "home", "end", "pageup", "pagedown",
	"up", "down", "left", "right",
]);
const ALIASES: Record<string, string> = { esc: "escape", return: "enter", pgup: "pageup", pgdn: "pagedown", del: "delete", ins: "insert" };

/** Lower-cased pi KeyId ("f9", "ctrl+shift+m") or undefined when the text is not a valid key. */
export function normalizeKey(input: string): string | undefined {
	const parts = input.trim().toLowerCase().split("+").map((p) => p.trim());
	if (parts.some((p) => p === "")) return undefined;
	const base = ALIASES[parts.at(-1)!] ?? parts.at(-1)!;
	const mods = parts.slice(0, -1).map((m) => (m === "control" ? "ctrl" : m === "cmd" || m === "meta" ? "super" : m));
	if (!mods.every((m) => MODIFIERS.has(m)) || new Set(mods).size !== mods.length) return undefined;
	const valid = /^f([1-9]|1\d|20)$/.test(base) || /^[a-z0-9]$/.test(base) || NAMED.has(base) || /^[`\-=[\]\\;',./]$/.test(base);
	if (!valid) return undefined;
	const order = ["ctrl", "shift", "alt", "super"];
	return [...mods.sort((a, b) => order.indexOf(a) - order.indexOf(b)), base].join("+");
}

/** A key that would eat normal typing or navigation when pressed bare. */
export function isTypingKey(key: string): boolean {
	if (key.includes("+")) {
		const mods = key.split("+").slice(0, -1);
		// shift+<letter> is still typing
		return mods.length === 1 && mods[0] === "shift" && /^[a-z0-9]$/.test(key.split("+").at(-1)!);
	}
	return !/^f([1-9]|1\d|20)$/.test(key);
}

export type KeyCheck =
	| { ok: true; key: string; warning?: string }
	| { ok: false; reason: string };

export function checkToggleKey(input: string, bindings: Bindings, opts: { force?: boolean } = {}): KeyCheck {
	const key = normalizeKey(input);
	if (!key) return { ok: false, reason: `"${input}" is not a valid key (examples: f9, ctrl+g, alt+space)` };
	if (isTypingKey(key)) {
		return { ok: false, reason: `"${key}" would break normal typing/navigation; use an F-key or a ctrl/alt combination` };
	}
	if (key === "escape") return { ok: false, reason: "escape is the cancel key" };
	for (const [action, keys] of Object.entries(bindings)) {
		const list = keys === undefined ? [] : Array.isArray(keys) ? keys : [keys];
		if (!list.some((k) => k.toLowerCase() === key)) continue;
		if (RESERVED_ACTIONS.includes(action)) return { ok: false, reason: `"${key}" is bound to pi's ${action} and cannot be used` };
		if (!opts.force) return { ok: false, reason: `"${key}" is already bound to pi's ${action}; pick another key or add --force to share it` };
		return { ok: true, key, warning: `"${key}" is also bound to pi's ${action}; handsfree takes the key first` };
	}
	return { ok: true, key };
}
