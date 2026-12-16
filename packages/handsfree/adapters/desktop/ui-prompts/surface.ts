/**
 * Desktop PromptSurface for pi's generic blocking prompts: `ctx.ui.confirm / select / input` opened by any other
 * extension (typically a permission gate in a `tool_call` handler) or by pi itself.
 *
 * Detection: pi emits `ui_prompt_start` / `ui_prompt_end` (`{kind, title}`) around every such prompt. The content
 * (confirm message, select options) comes from the `ctx.ui` tap (tap.ts), matched by kind + title. A prompt whose
 * content could not be captured, a `custom` / `editor` prompt (rpiv's ask_user_question dialog is `custom` and has
 * its own surface), or one that `describe` declines (secrets, destructive free text, too many options) is NOT
 * handled: handsfree stays silent and the keyboard flow is unchanged.
 *
 * Answering: the same injected keystrokes as the ask_user_question surface (shared injector, generic-keystrokes.ts). Any real
 * key the user presses (`keyPressed`) releases the prompt: keyboard always wins.
 */
import type { PromptAnswer, PromptDescriptor, PromptSurface, PromptSurfaceEvent, Unsubscribe, Clock } from "../../../core/types.ts";
import type { CapturedPrompt } from "../../../core/permission/tool-context.ts";
import type { Injectable } from "../ask-user/bindings.ts";
import type { Injector } from "../injector.ts";
import { genericKeystrokes } from "./generic-keystrokes.ts";
import { UnsupportedAnswerError } from "../ask-user/keys.ts";

export interface GenericSurfaceDeps {
	clock: Clock;
	injector: Injector;
	/** Content recorded by the ctx.ui tap for a prompt that just started. */
	take(kind: "select" | "confirm" | "input", title: string | undefined): CapturedPrompt | undefined;
	/** Captured prompt -> what to read aloud; undefined = do not handle it. */
	describe(captured: CapturedPrompt, id: string): PromptDescriptor | undefined;
	/** Interactive TUI, compatible keybindings. Evaluated per prompt. */
	capability(): Injectable;
	/** Handsfree is on (otherwise every prompt is ignored). */
	enabled(): boolean;
	/** Another surface owns the screen right now (an ask_user_question dialog is open). */
	suppressed?(): boolean;
	notice?(message: string): void;
	/** Time the dialog gets to mount before the first key (default 250 ms). */
	settleMs?: number;
	/** How long to wait for the dialog to close after the answer (default 400 ms). */
	closeWaitMs?: number;
}

export interface GenericSurface extends PromptSurface {
	/** pi's `ui_prompt_start` event. */
	promptStart(e: { kind: string; title?: string }): void;
	/** pi's `ui_prompt_end` event. */
	promptEnd(e: { kind: string; title?: string }): void;
	/** The user pressed a real key (classified by the shared injector). */
	keyPressed(): void;
	dispose(): void;
	stats(): { handled: number; unreadable: number };
}

interface Open {
	id: string;
	kind: "confirm" | "select" | "input";
	optionCount: number;
	startedAt: number;
	released: boolean;
	ended: boolean;
	busy: boolean;
	expectEnd: boolean;
	endWaiters: (() => void)[];
}

const HANDLED_KINDS = new Set(["select", "confirm", "input"]);

export function createGenericSurface(deps: GenericSurfaceDeps): GenericSurface {
	const { clock, injector } = deps;
	const settleMs = deps.settleMs ?? 250;
	const closeWaitMs = deps.closeWaitMs ?? 400;
	const handlers = new Set<(e: PromptSurfaceEvent) => void>();
	let seq = 0;
	let open: Open | undefined;
	let noticed = false;
	let handled = 0;
	let unreadable = 0;
	let disposed = false;

	const emit = (e: PromptSurfaceEvent): void => {
		for (const h of [...handlers]) h(e);
	};

	/** Stop driving this prompt by voice; report it closed so the controller drops it. */
	function takeOver(o: Open, report: boolean): void {
		if (o.released) return;
		o.released = true;
		if (report) emit({ type: "closed", id: o.id });
	}

	function promptStart(e: { kind: string; title?: string }): void {
		if (disposed || !HANDLED_KINDS.has(e.kind)) return;
		if (!deps.enabled() || deps.suppressed?.()) return;
		const kind = e.kind as Open["kind"];
		const captured = deps.take(kind, e.title);
		if (!captured) {
			unreadable++;
			return; // content unknown: never answer what we cannot read
		}
		const cap = deps.capability();
		if (!cap.ok) {
			if (!noticed) {
				noticed = true;
				deps.notice?.(`handsfree: voice answers for pi prompts are off (${cap.reason}); use the keyboard`);
			}
			return;
		}
		const id = `ui:${clock.now().toString(36)}:${++seq}`;
		const prompt = deps.describe(captured, id);
		if (!prompt) return;
		if (prompt.kind === "input" && !cap.freeText) return;
		if (open && !open.ended) takeOver(open, true); // a new prompt replaced the old one
		open = {
			id,
			kind,
			optionCount: prompt.options.length,
			startedAt: clock.now(),
			released: false,
			ended: false,
			busy: false,
			expectEnd: false,
			endWaiters: [],
		};
		handled++;
		emit({ type: "open", prompt });
	}

	function promptEnd(e: { kind: string }): void {
		const o = open;
		if (!o || o.ended || e.kind !== o.kind) return;
		o.ended = true;
		open = undefined;
		for (const w of o.endWaiters.splice(0)) w();
		if (!o.expectEnd) takeOver(o, true); // keyboard answered / cancelled / timed out
		else o.released = true;
		injector.reset();
	}

	async function submit(id: string, answer: PromptAnswer): Promise<void> {
		const o = open;
		if (!o || o.ended || o.released || o.id !== id) throw new Error("the prompt is no longer open");
		if (o.busy) throw new Error("an answer is already being entered");
		const cap = deps.capability();
		if (!cap.ok) throw new Error(`cannot answer by voice: ${cap.reason}`);
		if (answer.kind === "freetext" && !cap.freeText) throw new Error("free-text answers are off (Enter is bound to newline in pi's keybindings)");
		let keys: string[];
		try {
			keys = genericKeystrokes({ kind: o.kind, optionCount: o.optionCount }, answer);
		} catch (err) {
			if (err instanceof UnsupportedAnswerError) throw new Error(`cannot answer by voice: ${err.message}`);
			throw err;
		}
		o.busy = true;
		o.expectEnd = true;
		try {
			const wait = o.startedAt + settleMs - clock.now();
			if (wait > 0) await injector.sleep(wait); // let the dialog finish mounting
			await injector.send(keys, () => (o.ended ? "the prompt was closed" : o.released ? "the keyboard took over" : undefined));
			if (!o.ended) {
				await new Promise<void>((resolve) => {
					const cancel = clock.setTimeout(resolve, closeWaitMs);
					o.endWaiters.push(() => (cancel(), resolve()));
				});
			}
			if (!o.ended) {
				o.expectEnd = false;
				takeOver(o, false); // unknown dialog state: the keyboard decides from here
				throw new Error("the dialog did not close; finish it on the keyboard");
			}
		} finally {
			o.busy = false;
		}
	}

	return {
		subscribe(h): Unsubscribe {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		submit,
		release(id) {
			if (open && open.id === id) takeOver(open, false);
		},
		promptStart(e) {
			try {
				promptStart(e);
			} catch {
				// handsfree failures must never break pi's prompt
			}
		},
		promptEnd(e) {
			try {
				promptEnd(e);
			} catch {
				// same
			}
		},
		keyPressed() {
			const o = open;
			if (o && !o.released && !o.ended) takeOver(o, true);
		},
		stats: () => ({ handled, unreadable }),
		dispose() {
			disposed = true;
			open = undefined;
			handlers.clear();
		},
	};
}
