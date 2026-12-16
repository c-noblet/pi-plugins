/**
 * Desktop PromptSurface for `ask_user_question` (@juicesharp/rpiv-ask-user-question).
 *
 * Detection: the package emits `rpiv:ask-user:prompt` (the questions) and then `rpiv:ask-user:blocked`
 * `{active:true}` when its TUI dialog starts awaiting input, and `{active:false}` when it ends (answer, cancel,
 * error). Without the package no events arrive and this surface simply never opens a prompt.
 *
 * Answering: the dialog has no answer API, so a parsed answer is injected as the keys a keyboard user would press
 * (see keys.ts) through `inject` (desktop: emit on process.stdin, the same path real keystrokes take; pi's
 * `onTerminalInput` hooks and the focused dialog then see them like any other key). The keyboard keeps working:
 * we only ever add keys. Any other key the user presses (`noteInput`) releases the voice prompt for the whole
 * dialog: it is reported `closed`, nothing more is injected, and later questions are left to the keyboard.
 *
 * One dialog may hold several questions. They are announced one at a time (`open` for question i+1 only after the
 * controller saw question i answered), each with its own unique id.
 */
import type { Clock, PromptAnswer, PromptDescriptor, PromptSurface, PromptSurfaceEvent, Unsubscribe } from "../../../core/types.ts";
import { type Injectable } from "./bindings.ts";
import { createInjector, type Injector } from "../injector.ts";
import { keystrokesFor, UnsupportedAnswerError } from "./keys.ts";

export const ASK_USER_PROMPT_EVENT = "rpiv:ask-user:prompt";
export const ASK_USER_BLOCKED_EVENT = "rpiv:ask-user:blocked";

export interface AskUserEventBus {
	on(channel: string, handler: (payload: unknown) => void): () => void;
}

export interface AskUserSurfaceDeps {
	events: AskUserEventBus;
	clock: Clock;
	/** Feed one input unit (escape sequence or character) into pi's terminal input path. */
	inject(data: string): void;
	/** Shared injector (one for all surfaces). Default: a private one built from `inject`/`paceMs`. */
	injector?: Injector;
	/** Whether answering is possible right now (interactive TTY, compatible keybindings). Evaluated per dialog. */
	capability(): Injectable;
	/** One-line explanation shown to the user (e.g. why voice answering is off). */
	notice?(message: string): void;
	/** Time the dialog gets to mount before the first key (default 250 ms). */
	settleMs?: number;
	/** Gap between injected keys (default 8 ms). */
	paceMs?: number;
	/** How long to wait for the dialog to close after the last answer (default 400 ms). */
	closeWaitMs?: number;
	/** Delay before the next question of a dialog is announced (default 60 ms). */
	nextQuestionDelayMs?: number;
}

export interface AskUserSurface extends PromptSurface {
	/** Feed every terminal input unit here (after the PTT trigger had its chance). */
	noteInput(data: string): void;
	/** The user pressed a real key (already classified by the shared injector): voice leaves the dialog alone. */
	keyPressed(): void;
	/** True while an ask_user_question dialog is open (generic prompts must stay out of its way). */
	dialogOpen(): boolean;
	dispose(): void;
	/** Diagnostics for /handsfree status. */
	stats(): { dialogs: number };
}

interface Question {
	question: string;
	header: string;
	multiSelect: boolean;
	options: { label: string; description: string }[];
}

interface Dialog {
	base: string;
	questions: Question[];
	blockedAt: number;
	index: number;
	currentId: string | undefined;
	/** Voice no longer drives this dialog (user took over, released, or we lost sync). */
	released: boolean;
	ended: boolean;
	busy: boolean;
	/** Our own last answer is expected to close the dialog; its end is then not reported as `closed`. */
	expectEnd: boolean;
	endWaiters: (() => void)[];
}

const PENDING_MAX_AGE_MS = 60_000;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

/** Defensive parse of the `rpiv:ask-user:prompt` payload (append-only contract: unknown fields tolerated). */
export function parsePromptPayload(payload: unknown): Question[] | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.questions) || payload.questions.length === 0) return undefined;
	const out: Question[] = [];
	for (const q of payload.questions) {
		if (!isRecord(q) || typeof q.question !== "string" || !Array.isArray(q.options) || q.options.length === 0) return undefined;
		const options: Question["options"] = [];
		for (const o of q.options) {
			if (!isRecord(o) || typeof o.label !== "string") return undefined;
			options.push({ label: o.label, description: typeof o.description === "string" ? o.description : "" });
		}
		out.push({ question: q.question, header: typeof q.header === "string" ? q.header : "", multiSelect: q.multiSelect === true, options });
	}
	return out;
}

export function createAskUserSurface(deps: AskUserSurfaceDeps): AskUserSurface {
	const { clock } = deps;
	const settleMs = deps.settleMs ?? 250;
	const injector = deps.injector ?? createInjector({ clock, inject: deps.inject, paceMs: deps.paceMs });
	const closeWaitMs = deps.closeWaitMs ?? 400;
	const nextDelayMs = deps.nextQuestionDelayMs ?? 60;
	const handlers = new Set<(e: PromptSurfaceEvent) => void>();
	let seq = 0;
	let pending: { questions: Question[]; at: number } | undefined;
	let dialog: Dialog | undefined;
	let noticed = false;
	let disposed = false;
	let dialogs = 0;

	const emit = (e: PromptSurfaceEvent): void => {
		for (const h of [...handlers]) h(e);
	};
	const sleep = injector.sleep;

	function descriptor(d: Dialog, i: number): PromptDescriptor {
		const q = d.questions[i]!;
		return {
			id: `${d.base}:q${i}`,
			kind: "question",
			text: q.question,
			options: q.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
			multiSelect: q.multiSelect,
		};
	}

	function openQuestion(d: Dialog, i: number): void {
		d.index = i;
		const p = descriptor(d, i);
		d.currentId = p.id;
		emit({ type: "open", prompt: p });
	}

	/** Stop driving this dialog by voice; reports the open question as closed unless told not to. */
	function takeOver(d: Dialog, report: boolean): void {
		if (d.released) return;
		d.released = true;
		if (report && d.currentId !== undefined) emit({ type: "closed", id: d.currentId });
	}

	function onPrompt(payload: unknown): void {
		const questions = parsePromptPayload(payload);
		pending = questions ? { questions, at: clock.now() } : undefined;
	}

	function onBlocked(payload: unknown): void {
		if (!isRecord(payload) || typeof payload.active !== "boolean") return;
		if (payload.active) {
			if (dialog) endDialog(); // a new wait started: the old dialog is gone
			const p = pending;
			pending = undefined;
			if (!p || clock.now() - p.at > PENDING_MAX_AGE_MS) return;
			const cap = deps.capability();
			if (!cap.ok) {
				if (!noticed) {
					noticed = true;
					deps.notice?.(`handsfree: voice answers for ask_user_question are off (${cap.reason}); use the keyboard`);
				}
				return;
			}
			const d: Dialog = {
				base: `ask-user:${clock.now().toString(36)}:${++seq}`,
				questions: p.questions,
				blockedAt: clock.now(),
				index: 0,
				currentId: undefined,
				released: false,
				ended: false,
				busy: false,
				expectEnd: false,
				endWaiters: [],
			};
			dialog = d;
			dialogs++;
			openQuestion(d, 0);
		} else {
			pending = undefined;
			endDialog();
		}
	}

	function endDialog(): void {
		const d = dialog;
		dialog = undefined;
		if (!d) return;
		d.ended = true;
		const expected = d.expectEnd;
		for (const w of d.endWaiters.splice(0)) w();
		if (!expected) takeOver(d, true); // keyboard answered / cancelled / timed out
		else d.released = true;
		injector.reset();
	}

	async function submit(id: string, answer: PromptAnswer): Promise<void> {
		const d = dialog;
		if (!d || d.ended || d.released || d.currentId !== id) throw new Error("the question is no longer open");
		if (d.busy) throw new Error("an answer is already being entered");
		const cap = deps.capability();
		if (!cap.ok) throw new Error(`cannot answer by voice: ${cap.reason}`);
		if (answer.kind === "freetext" && !cap.freeText) throw new Error("free-text answers are off (Enter is bound to newline in pi's keybindings)");
		const q = d.questions[d.index]!;
		const last = d.index === d.questions.length - 1;
		let keys: string[];
		try {
			keys = keystrokesFor({ optionCount: q.options.length, multiSelect: q.multiSelect }, answer, { submitTabFollows: last && d.questions.length > 1 });
		} catch (err) {
			if (err instanceof UnsupportedAnswerError) throw new Error(`cannot answer by voice: ${err.message}`);
			throw err;
		}
		const endsDialog = answer.kind === "cancel" || last;
		const index = d.index;
		d.busy = true;
		if (endsDialog) d.expectEnd = true;
		const alive = (): boolean => !d.ended && !d.released;
		try {
			const wait = d.blockedAt + settleMs - clock.now();
			if (wait > 0) await sleep(wait); // let the dialog finish mounting
			await injector.send(keys, () => (alive() ? undefined : d.ended ? "the question was closed" : "the keyboard took over"));
			if (endsDialog) {
				if (!d.ended) await new Promise<void>((resolve) => {
					const t = clock.setTimeout(resolve, closeWaitMs);
					d.endWaiters.push(() => (t(), resolve()));
				});
				if (!d.ended) {
					d.expectEnd = false;
					takeOver(d, false); // unknown dialog state: the keyboard decides from here
					throw new Error("the dialog did not close; finish the question on the keyboard");
				}
				return;
			}
			if (d.released) throw new Error("the keyboard took over");
			// Advance: announce the next question once the controller has processed this answer.
			clock.setTimeout(() => {
				if (disposed || dialog !== d || d.released || d.ended || d.index !== index) return;
				openQuestion(d, index + 1);
			}, nextDelayMs);
			d.currentId = undefined; // this question is answered; the next one is announced above
		} finally {
			d.busy = false;
		}
	}

	const offs: Unsubscribe[] = [
		deps.events.on(ASK_USER_PROMPT_EVENT, (p) => guard(() => onPrompt(p))),
		deps.events.on(ASK_USER_BLOCKED_EVENT, (p) => guard(() => onBlocked(p))),
	];

	function keyPressed(): void {
		const d = dialog;
		// The user is on the keyboard: voice leaves this dialog alone from now on (even between two questions).
		if (d && !d.released && !d.ended) takeOver(d, d.currentId !== undefined);
	}

	/** A listener must never break the tool that emitted the event. */
	function guard(fn: () => void): void {
		try {
			fn();
		} catch {
			// swallow: handsfree failures must not break ask_user_question
		}
	}

	return {
		subscribe(h): Unsubscribe {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		submit,
		stats: () => ({ dialogs }),
		release(id) {
			if (dialog && dialog.currentId === id) takeOver(dialog, false);
		},
		noteInput(data) {
			if (injector.classify(data) === "user") keyPressed();
		},
		keyPressed,
		dialogOpen: () => dialog !== undefined && !dialog.ended,
		dispose() {
			disposed = true;
			for (const off of offs) off();
			dialog = undefined;
			pending = undefined;
			injector.reset();
		},
	};
}
