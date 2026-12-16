import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskUserSurface, ASK_USER_PROMPT_EVENT, ASK_USER_BLOCKED_EVENT, type AskUserSurface } from "../adapters/desktop/ask-user/surface.ts";
import { KEY } from "../adapters/desktop/ask-user/keys.ts";
import type { PromptDescriptor, PromptSurfaceEvent } from "../core/types.ts";
import { FakeClock, flush } from "./fakes.ts";

const Q1 = { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "r", hasPreview: false }, { label: "Green", description: "g", hasPreview: false }, { label: "Blue", description: "b", hasPreview: false }] };
const Q2 = { question: "Which toppings?", header: "Toppings", multiSelect: true, options: [{ label: "Ham", description: "h", hasPreview: false }, { label: "Cheese", description: "c", hasPreview: false }] };

function rig(opts: { capability?: () => { ok: true; freeText: boolean } | { ok: false; reason: string }; dialogEndsOnLast?: boolean; loopback?: boolean } = {}) {
	const clock = new FakeClock();
	const handlers = new Map<string, ((p: unknown) => void)[]>();
	const events = {
		on(ch: string, h: (p: unknown) => void) {
			handlers.set(ch, [...(handlers.get(ch) ?? []), h]);
			return () => handlers.set(ch, (handlers.get(ch) ?? []).filter((x) => x !== h));
		},
	};
	const emit = (ch: string, p: unknown): void => void (handlers.get(ch) ?? []).forEach((h) => h(p));
	const injected: string[] = [];
	const notices: string[] = [];
	const out: PromptSurfaceEvent[] = [];
	let surface!: AskUserSurface;
	let remainingEnterKeysToClose = 0; // the fake dialog closes after this many Enter/Esc keys when armed
	const inject = (d: string): void => {
		injected.push(d);
		if (opts.loopback !== false) {
			// pi echoes injected keys through the terminal-input hook (ESC arrives asynchronously)
			if (d === KEY.escape) setImmediate(() => surface.noteInput(d));
			else surface.noteInput(d);
		}
		if ((d === KEY.enter || d === KEY.escape) && remainingEnterKeysToClose > 0 && --remainingEnterKeysToClose === 0) {
			queueMicrotask(() => emit(ASK_USER_BLOCKED_EVENT, { active: false }));
		}
	};
	surface = createAskUserSurface({
		events, clock, inject,
		capability: opts.capability ?? (() => ({ ok: true, freeText: true })),
		notice: (m) => void notices.push(m),
	});
	surface.subscribe((e) => out.push(e));
	const opens = (): PromptDescriptor[] => out.flatMap((e) => (e.type === "open" ? [e.prompt] : []));
	const closes = (): string[] => out.flatMap((e) => (e.type === "closed" ? [e.id] : []));
	const dialog = (questions: unknown[], closeAfterEnters = 0): void => {
		remainingEnterKeysToClose = closeAfterEnters;
		emit(ASK_USER_PROMPT_EVENT, { questions });
		emit(ASK_USER_BLOCKED_EVENT, { active: true });
	};
	/** Lets the submit promise run: settle delay, pace delays, close wait. */
	const run = async <T>(p: Promise<T>): Promise<T> => {
		let done = false;
		let value!: T;
		let error: unknown;
		p.then((v) => ((done = true), (value = v)), (e) => ((done = true), (error = e)));
		for (let i = 0; i < 400 && !done; i++) {
			await flush();
			clock.advance(10);
		}
		await flush();
		if (!done) throw new Error("submit did not settle");
		if (error) throw error;
		return value;
	};
	return { surface, clock, emit, injected, notices, out, opens, closes, dialog, run };
}

test("prompt + blocked events open the first question with its text and option labels", () => {
	const r = rig();
	r.dialog([Q1]);
	const [p] = r.opens();
	assert.equal(r.opens().length, 1);
	assert.equal(p!.kind, "question");
	assert.equal(p!.text, "Which colour?");
	assert.deepEqual(p!.options.map((o) => o.label), ["Red", "Green", "Blue"]);
	assert.equal(p!.multiSelect, false);
});

test("without the events (rpiv-ask-user-question not installed) nothing ever opens, and a bare 'blocked' does not either", () => {
	const r = rig();
	r.emit(ASK_USER_BLOCKED_EVENT, { active: true });
	r.emit(ASK_USER_PROMPT_EVENT, { questions: [Q1] }); // prompt without blocked (e.g. dialog failed to load)
	assert.equal(r.opens().length, 0);
});

test("malformed payloads are ignored, unknown extra fields tolerated", () => {
	const r = rig();
	r.emit(ASK_USER_PROMPT_EVENT, { questions: "nope" });
	r.emit(ASK_USER_BLOCKED_EVENT, { active: true });
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	r.emit(ASK_USER_PROMPT_EVENT, { questions: [{ ...Q1, future: 1 }], extra: true });
	r.emit(ASK_USER_BLOCKED_EVENT, { active: true, more: 1 });
	assert.equal(r.opens().length, 1);
});

test("single question: submit injects exactly the keyboard keys once the dialog had time to mount, then resolves when it closes", async () => {
	const r = rig();
	r.dialog([Q1], 1);
	const id = r.opens()[0]!.id;
	let settled = false;
	const p = r.surface.submit(id, { kind: "options", indices: [2] }).then(() => (settled = true));
	await flush();
	assert.deepEqual(r.injected, [], "nothing injected before the dialog had settled");
	await r.run(p);
	assert.deepEqual(r.injected, [KEY.down, KEY.down, KEY.enter]);
	assert.equal(settled, true);
	assert.deepEqual(r.closes(), [], "our own answer closing the dialog is not a 'closed' event");
});

test("multi-question: each answer advances one question; the next one opens after the previous submit resolved; last one also hits Submit", async () => {
	const r = rig();
	r.dialog([Q1, Q2], 3); // closes after the 3rd Enter: Q1 confirm, Q2 "Next", Submit tab
	const first = r.opens()[0]!;
	await r.run(r.surface.submit(first.id, { kind: "options", indices: [1] }));
	assert.deepEqual(r.injected, [KEY.down, KEY.enter]);
	assert.equal(r.opens().length, 1, "next question is not announced before the controller saw the previous answer succeed");
	r.clock.advance(100);
	assert.equal(r.opens().length, 2);
	const second = r.opens()[1]!;
	assert.equal(second.text, "Which toppings?");
	assert.equal(second.multiSelect, true);
	assert.notEqual(second.id, first.id);
	r.injected.length = 0;
	await r.run(r.surface.submit(second.id, { kind: "options", indices: [0, 1] }));
	assert.deepEqual(r.injected, [KEY.space, KEY.down, KEY.space, KEY.down, KEY.down, KEY.enter, KEY.enter]);
	assert.deepEqual(r.closes(), []);
});

test("prompt ids are unique across dialogs and questions", () => {
	const r = rig();
	r.dialog([Q1, Q2]);
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	r.dialog([Q1]);
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	r.dialog([Q1]);
	const ids = r.opens().map((o) => o.id);
	assert.equal(ids.length, 3);
	assert.equal(new Set(ids).size, 3);
});

test("a real keypress closes the voice prompt (once) and leaves the dialog alone: no keys injected, no later questions", async () => {
	const r = rig();
	r.dialog([Q1, Q2]);
	const id = r.opens()[0]!.id;
	r.surface.noteInput("x");
	r.surface.noteInput("\x1b[A");
	assert.deepEqual(r.closes(), [id]);
	await assert.rejects(r.surface.submit(id, { kind: "options", indices: [0] }));
	assert.deepEqual(r.injected, []);
	r.clock.advance(1000);
	assert.equal(r.opens().length, 1);
});

test("a keypress while keys are being injected aborts the rest and reports closed", async () => {
	const r = rig({ loopback: false });
	r.dialog([Q1], 0);
	const id = r.opens()[0]!.id;
	const p = r.surface.submit(id, { kind: "options", indices: [2] });
	r.clock.advance(400);
	await flush();
	assert.equal(r.injected.length, 1);
	r.surface.noteInput("q"); // the user types while we are still pacing keys
	await assert.rejects(r.run(p));
	assert.equal(r.injected.length, 1);
	assert.deepEqual(r.closes(), [id]);
});

test("our own injected keys, key releases and terminal reports never count as a user keypress", () => {
	const r = rig();
	r.dialog([Q1]);
	for (const d of ["\x1b[I", "\x1b[O", "\x1b[13;1:3u", "\x1b[<0;10;5M", "\x1b[?62;4c", "\x1b]11;rgb:0000/0000/0000\x07"]) r.surface.noteInput(d);
	assert.deepEqual(r.closes(), []);
});

test("the dialog closing on its own (keyboard answer, Esc, timeout) reports closed for the open question", () => {
	const r = rig();
	r.dialog([Q1]);
	const id = r.opens()[0]!.id;
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	assert.deepEqual(r.closes(), [id]);
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	assert.deepEqual(r.closes(), [id], "no duplicate");
});

test("release leaves the dialog for the keyboard: no 'closed' event, no more questions, submit refused", async () => {
	const r = rig();
	r.dialog([Q1, Q2]);
	const id = r.opens()[0]!.id;
	r.surface.release(id);
	r.surface.noteInput("x"); // user then uses the keyboard: nothing to cancel anymore
	r.clock.advance(1000);
	assert.deepEqual(r.closes(), []);
	assert.equal(r.opens().length, 1);
	await assert.rejects(r.surface.submit(id, { kind: "cancel" }));
});

test("answers that cannot be expressed as keys are refused before any key is sent", async () => {
	const r = rig();
	r.dialog([Q1]);
	const id = r.opens()[0]!.id;
	await assert.rejects(r.run(r.surface.submit(id, { kind: "yes" })), /yes\/no/);
	await assert.rejects(r.run(r.surface.submit(id, { kind: "options", indices: [0, 1] })));
	assert.deepEqual(r.injected, []);
	// and the prompt is still usable afterwards
	await r.run(Promise.resolve());
	assert.deepEqual(r.closes(), []);
});

test("a stale or foreign prompt id is rejected", async () => {
	const r = rig();
	r.dialog([Q1]);
	await assert.rejects(r.surface.submit("ask-user:nope", { kind: "cancel" }));
	r.emit(ASK_USER_BLOCKED_EVENT, { active: false });
	await assert.rejects(r.surface.submit(r.opens()[0]!.id, { kind: "cancel" }));
});

test("cancel sends Escape, tolerates pi echoing the ESC asynchronously, and resolves when the dialog closes", async () => {
	const r = rig();
	r.dialog([Q1], 1);
	const id = r.opens()[0]!.id;
	await r.run(r.surface.submit(id, { kind: "cancel" }));
	assert.deepEqual(r.injected, [KEY.escape]);
	await flush();
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.closes(), []);
});

test("if the dialog does not close after the last answer, submit fails (stays on the keyboard) instead of pretending success", async () => {
	const r = rig();
	r.dialog([Q1], 0); // never closes
	const id = r.opens()[0]!.id;
	await assert.rejects(r.run(r.surface.submit(id, { kind: "options", indices: [0] })), /did not close/);
});

test("free text is typed into the 'Type something.' row", async () => {
	const r = rig();
	r.dialog([Q1], 1);
	await r.run(r.surface.submit(r.opens()[0]!.id, { kind: "freetext", text: "mauve" }));
	assert.deepEqual(r.injected, [KEY.down, KEY.down, KEY.down, "m", "a", "u", "v", "e", KEY.enter]);
});

test("when pi keybindings make injection unsafe, no prompt opens and the reason is shown once", () => {
	const r = rig({ capability: () => ({ ok: false, reason: "tui.select.down no longer includes the Down arrow" }) });
	r.dialog([Q1]);
	r.dialog([Q1]);
	assert.equal(r.opens().length, 0);
	assert.equal(r.notices.length, 1);
	assert.match(r.notices[0]!, /Down arrow/);
});

test("free text is refused when Enter is bound to newline", async () => {
	const r = rig({ capability: () => ({ ok: true, freeText: false }) });
	r.dialog([Q1], 1);
	await assert.rejects(r.run(r.surface.submit(r.opens()[0]!.id, { kind: "freetext", text: "x" })), /free-text/);
	assert.deepEqual(r.injected, []);
});

test("stats count the dialogs handled", () => {
	const r = rig();
	assert.equal(r.surface.stats().dialogs, 0);
	r.dialog([Q1]);
	assert.equal(r.surface.stats().dialogs, 1);
});

test("dispose unsubscribes from the events", () => {
	const r = rig();
	r.surface.dispose();
	r.dialog([Q1]);
	assert.equal(r.opens().length, 0);
});
