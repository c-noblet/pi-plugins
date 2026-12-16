/**
 * Read-only tap on pi's shared `ctx.ui` object: records what `select / confirm / input` are called with (the
 * options and the confirm message, which pi's `ui_prompt_start` event does not carry) and passes every call
 * through unchanged.
 *
 * It is a monkey-patch, so it is built to never hurt anybody:
 *  - the wrapper calls the original with the same arguments and returns its result (a rejection or a throw is the
 *    caller's, untouched); recording is in a try/catch and cannot throw;
 *  - `detach()` restores the original; if somebody wrapped on top of us meanwhile, the original cannot be put back
 *    without removing their wrapper, so ours is switched to pure pass-through instead;
 *  - attach is idempotent per `ui` object, a different `ui` object detaches the previous one first.
 * Known limits: extensions that destructured `ctx.ui.confirm` before we attached bypass the tap (their prompts are
 * then unreadable and handsfree stays silent); `ui.custom` / `ui.editor` are never tapped.
 */
import type { CapturedPrompt } from "../../../core/permission/tool-context.ts";

type AnyFn = (...args: unknown[]) => unknown;
type UiObject = Record<string, unknown>;
const METHODS = ["select", "confirm", "input"] as const;
type Method = (typeof METHODS)[number];

const STASH_TTL_MS = 2_000;
const STASH_MAX = 8;

export interface UiTap {
	/** Start recording on this `ui` object. Returns false when it cannot be patched (frozen, no such methods). */
	attach(ui: unknown): boolean;
	/** Stop recording and restore the original methods. Always safe to call. */
	detach(): void;
	readonly attached: boolean;
	/** The newest recorded call of this kind and title (removing it and older same-title entries), if still fresh. */
	take(kind: Method, title: string | undefined): CapturedPrompt | undefined;
}

export function createUiTap(now: () => number = Date.now): UiTap {
	let target: UiObject | undefined;
	let restore: (() => void) | undefined;
	let stash: { kind: Method; title: string; at: number; captured: CapturedPrompt }[] = [];

	const str = (v: unknown): string => (typeof v === "string" ? v : "");

	function record(m: Method, args: unknown[]): void {
		try {
			const title = str(args[0]).trim();
			let captured: CapturedPrompt;
			if (m === "confirm") captured = { kind: "confirm", title, message: str(args[1]) };
			else if (m === "select") captured = { kind: "select", title, options: Array.isArray(args[1]) ? (args[1] as unknown[]).map((o) => (typeof o === "string" ? o : "")) : [] };
			else captured = { kind: "input", title, placeholder: str(args[1]) };
			stash.push({ kind: m, title, at: now(), captured });
			if (stash.length > STASH_MAX) stash.shift();
		} catch {
			// recording must never affect the caller
		}
	}

	function detach(): void {
		restore?.();
		restore = undefined;
		target = undefined;
		stash = [];
	}

	return {
		get attached() {
			return target !== undefined;
		},
		attach(ui) {
			if (typeof ui !== "object" || ui === null) return false;
			if (target === ui) return true;
			detach();
			const obj = ui as UiObject;
			const undo: (() => void)[] = [];
			try {
				for (const m of METHODS) {
					const orig = obj[m];
					if (typeof orig !== "function") continue;
					let live = true;
					const wrapper = function (this: unknown, ...args: unknown[]): unknown {
						if (live) record(m, args);
						return (orig as AnyFn).apply(obj, args);
					};
					obj[m] = wrapper;
					if (obj[m] !== wrapper) {
						live = false; // assignment silently ignored
						continue;
					}
					undo.push(() => {
						live = false; // pure pass-through from now on, in every case
						if (obj[m] === wrapper) obj[m] = orig;
					});
				}
			} catch {
				for (const u of undo) u();
				return false;
			}
			if (undo.length === 0) return false;
			target = obj;
			restore = () => {
				for (const u of undo) {
					try {
						u();
					} catch {
						// nothing more we can do
					}
				}
			};
			return true;
		},
		detach,
		take(kind, title) {
			const cutoff = now() - STASH_TTL_MS;
			stash = stash.filter((e) => e.at >= cutoff);
			const t = (title ?? "").trim();
			for (let i = stash.length - 1; i >= 0; i--) {
				const e = stash[i]!;
				if (e.kind !== kind || e.title !== t) continue;
				stash = stash.filter((x, j) => j > i || !(x.kind === kind && x.title === t));
				return e.captured;
			}
			return undefined;
		},
	};
}
