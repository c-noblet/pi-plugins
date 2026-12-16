import { test } from "node:test";
import assert from "node:assert/strict";
import { createAnswerSession, type AnswerSession } from "../core/answer/session.ts";
import { confirmPhrase, parseConfirm, type Pending } from "../core/answer/confirm.ts";
import { classifyDestructive } from "../core/answer/destructive.ts";
import type { AnswerVerdict, PromptDescriptor, Transcript } from "../core/types.ts";
import { createController, type Controller, type Sink } from "../core/controller.ts";
import { FakeClock, FakeListener, FakeSpeaker, FakeSurface, FakeTrigger, flush } from "./fakes.ts";

const T = (text: string, language = "en", confidence = 0.9): Transcript => ({ text, language, confidence });
const q = (labels: string[], over: Partial<PromptDescriptor> = {}): PromptDescriptor => ({
	id: "p1", kind: "question", text: "Which one?", options: labels.map((label) => ({ label })), ...over,
});
const RM: PromptDescriptor = { id: "rm", kind: "permission", text: "Allow bash: rm -rf build?", options: [] };

function session(over: Parameters<typeof createAnswerSession>[0] = {}): { s: AnswerSession; clock: FakeClock } {
	const clock = new FakeClock();
	return { s: createAnswerSession({ now: clock.now, ...over }), clock };
}
const parse = (s: AnswerSession, p: PromptDescriptor, text: string, confirming = false): AnswerVerdict =>
	s.parseAnswer(T(text), p, { confirming });
const say = (s: AnswerSession, p: PromptDescriptor, confirming = false, language = "en"): string =>
	s.describePrompt(p, { confirming, language }).map((c) => c.text).join(" ");

// ---------------------------------------------------------------- classifier

test("classifier: built-in groups in four languages, flags and custom words", () => {
	const g = (t: string, extra: string[] = []): string[] => classifyDestructive(t, extra).map((h) => h.group).sort();
	assert.deepEqual(g("Delete the file"), ["delete"]);
	assert.deepEqual(g("Removing old branches"), ["delete"]);
	assert.deepEqual(g("rm -rf /tmp/x"), ["delete"]);
	assert.deepEqual(g("git push --force"), ["force"]);
	assert.deepEqual(g("git push -f origin main"), ["force"]);
	assert.deepEqual(g("git reset --hard HEAD~1"), ["reset"]);
	assert.deepEqual(g("Overwrite existing file"), ["overwrite"]);
	assert.deepEqual(g("supprimer le fichier"), ["delete"]);
	assert.deepEqual(g("Écraser le fichier"), ["overwrite"]);
	assert.deepEqual(g("Datei löschen"), ["delete"]);
	assert.deepEqual(g("Änderungen verwerfen"), ["discard"]);
	assert.deepEqual(g("ファイルを削除"), ["delete"]);
	assert.deepEqual(g("上書き保存"), ["overwrite"]);
	assert.deepEqual(g("Discard changes and reset"), ["discard", "reset"]);
	assert.deepEqual(g("Nuke the db", ["nuke"]), ["nuke"]);
	assert.deepEqual(g("Nuke the db"), []);
	assert.deepEqual(g("Save the file"), []);
	assert.deepEqual(g("Keep everything"), []);
	assert.deepEqual(g("pi -rf"), g("pi -rf")); // deterministic
});

// ---------------------------------------------------------------- confirm phrases

const PENDING_DELETE: Pending = { answer: { kind: "yes" }, groups: ["delete"], hits: [], picked: "", expiresAt: Infinity };
const PENDING_GENERIC: Pending = { ...PENDING_DELETE, groups: [] };

test("confirm phrase: what is accepted, what is not (destructive: delete)", () => {
	const rows: [string, string][] = [
		["confirm delete", "confirmed"], ["Confirm, delete.", "confirmed"], ["confirmed delete", "confirmed"], ["I confirm delete", "confirmed"],
		["delete confirm", "confirmed"], ["yes, confirm delete", "confirmed"], ["confirm remove", "confirmed"], ["confirm deleting", "confirmed"],
		["confirm delete please", "confirmed"], ["confirme supprimer", "confirmed"], ["je confirme supprimer", "confirmed"], ["bestätige löschen", "confirmed"],
		["削除 確認", "confirmed"], ["確認 削除", "confirmed"], ["確認します、削除", "confirmed"],
		["yes", "wrong"], ["yeah sure", "wrong"], ["confirm", "wrong"], ["delete", "wrong"], ["ok", "wrong"], ["yes yes yes", "wrong"], ["confirm overwrite", "wrong"],
		["don't confirm delete", "wrong"], ["do not confirm delete", "wrong"], ["no confirm delete", "wrong"], ["confirm delete but wait", "wrong"],
		["confirm delete or not", "wrong"], ["confirm delete everything", "wrong"], ["I don't confirm", "wrong"], ["confirm one", "wrong"], ["maybe confirm delete", "wrong"],
		["never confirm delete", "wrong"], ["nicht bestätige löschen", "wrong"], ["confirm", "wrong"], ["", "wrong"], ["blah", "wrong"], ["what", "wrong"],
		["no", "denied"], ["nope", "denied"], ["don't", "denied"], ["nein", "denied"], ["non", "denied"], ["いいえ", "denied"],
		["cancel", "cancel"], ["stop", "cancel"], ["annuler", "cancel"], ["キャンセル", "cancel"],
		["no, but yes", "wrong"], ["no two", "wrong"],
	];
	for (const [text, expected] of rows) assert.equal(parseConfirm(text, PENDING_DELETE, []), expected, JSON.stringify(text));
});

test("confirm phrase: generic destructive (no vocabulary word) needs the confirm word alone", () => {
	assert.equal(parseConfirm("confirm", PENDING_GENERIC, []), "confirmed");
	assert.equal(parseConfirm("yes", PENDING_GENERIC, []), "wrong");
	assert.equal(parseConfirm("confirm it", PENDING_GENERIC, []), "confirmed");
	assert.equal(parseConfirm("don't confirm", PENDING_GENERIC, []), "wrong");
});

test("confirm phrase: custom confirm word and custom destructive word", () => {
	const p: Pending = { ...PENDING_DELETE, groups: ["nuke"] };
	assert.equal(parseConfirm("make it so nuke", p, ["nuke"], "make it so"), "confirmed");
	assert.equal(parseConfirm("confirm nuke", p, ["nuke"], "make it so"), "confirmed"); // built-in words keep working
	assert.equal(parseConfirm("make it so", p, ["nuke"], "make it so"), "wrong");
	assert.equal(confirmPhrase(["nuke"], "en", "make it so"), "make it so nuke");
});

test("spoken confirm phrase per language", () => {
	assert.equal(confirmPhrase(["delete"], "en"), "confirm delete");
	assert.equal(confirmPhrase(["delete"], "fr"), "confirme supprimer");
	assert.equal(confirmPhrase(["delete"], "de"), "bestätige löschen");
	assert.equal(confirmPhrase(["delete"], "ja"), "削除 確認");
	assert.equal(confirmPhrase([], "en"), "confirm");
	assert.equal(confirmPhrase(["overwrite"], "xx"), "confirm overwrite");
	// every phrase we speak is accepted by the parser
	for (const lang of ["en", "fr", "de", "ja"]) {
		for (const g of ["delete", "overwrite", "force", "reset", "discard", "uninstall", "kill"]) {
			const p: Pending = { ...PENDING_DELETE, groups: [g] };
			assert.equal(parseConfirm(confirmPhrase([g], lang), p, []), "confirmed", `${lang}/${g}`);
		}
	}
});

// ---------------------------------------------------------------- session policy

test("a bare yes never accepts a destructive permission; 'confirm delete' does", () => {
	const { s } = session();
	assert.deepEqual(parse(s, RM, "yes"), { kind: "needs-confirm" });
	assert.deepEqual(parse(s, RM, "yes", true), { kind: "unclear" }); // bare yes again: still no
	assert.deepEqual(parse(s, RM, "yeah, go ahead", true), { kind: "unclear" });
	assert.deepEqual(parse(s, RM, "confirm delete", true), { kind: "accept", answer: { kind: "yes" } });
});

test("wrong phrase re-asks (pending is kept), then the right phrase is accepted", () => {
	const { s } = session();
	parse(s, RM, "yes");
	assert.match(say(s, RM, true), /confirm delete/);
	assert.deepEqual(parse(s, RM, "confirm overwrite", true), { kind: "unclear" });
	const reask = say(s, RM, true);
	assert.match(reask, /not the confirmation/);
	assert.match(reask, /confirm delete/);
	assert.deepEqual(parse(s, RM, "confirm delete", true), { kind: "accept", answer: { kind: "yes" } });
});

test("saying no / cancel while confirming denies; a permission 'yes' becomes a 'no'", () => {
	const a = session().s;
	parse(a, RM, "yes");
	assert.deepEqual(parse(a, RM, "no", true), { kind: "accept", answer: { kind: "no" } });
	const b = session().s;
	parse(b, RM, "yes");
	assert.deepEqual(parse(b, RM, "cancel", true), { kind: "accept", answer: { kind: "cancel" } });
});

test("destructive option: confirm needed; declining drops it and re-reads the options; nothing is submitted by 'no'", () => {
	const p = q(["Keep files", "Delete everything"]);
	const { s } = session();
	assert.deepEqual(parse(s, p, "two"), { kind: "needs-confirm" });
	assert.match(say(s, p, true), /You chose: Delete everything.*confirm delete/s);
	assert.deepEqual(parse(s, p, "no", true), { kind: "unclear" });
	const again = say(s, p, true);
	assert.match(again, /not doing that/);
	assert.match(again, /Option 1: Keep files/);
	assert.match(again, /Option 2: Delete everything/);
	assert.deepEqual(parse(s, p, "one", true), { kind: "accept", answer: { kind: "options", indices: [0] } }); // fresh parse after the drop
});

test("destructive option answered by name goes through the same confirm", () => {
	const p = q(["Keep files", "Delete everything"]);
	const { s } = session();
	assert.deepEqual(parse(s, p, "delete everything"), { kind: "needs-confirm" });
	assert.deepEqual(parse(s, p, "confirm delete", true), { kind: "accept", answer: { kind: "options", indices: [1] } });
});

test("confirmation times out: late phrase is not accepted (timeouts deny), options are re-read from scratch", () => {
	const { s, clock } = session({ confirmTimeoutMs: 10_000 });
	parse(s, RM, "yes");
	clock.advance(10_001);
	assert.deepEqual(parse(s, RM, "confirm delete", true), { kind: "unclear" });
	assert.match(say(s, RM, true), /timed out/);
	// and "confirm delete" without a pending confirmation never accepts by itself
	assert.deepEqual(parse(s, RM, "confirm delete"), { kind: "unclear" });
	// a fresh "yes" starts the cycle again
	assert.deepEqual(parse(s, RM, "yes"), { kind: "needs-confirm" });
	clock.advance(9_000);
	assert.deepEqual(parse(s, RM, "confirm delete", true), { kind: "accept", answer: { kind: "yes" } });
});

test("a different prompt id forgets a pending confirmation", () => {
	const { s } = session();
	parse(s, RM, "yes");
	const other: PromptDescriptor = { ...RM, id: "other", text: "Allow bash: ls?" };
	assert.deepEqual(parse(s, other, "confirm delete", true), { kind: "unclear" });
	assert.deepEqual(parse(s, other, "yes"), { kind: "accept", answer: { kind: "yes" } });
});

test("ambiguity re-asks with both candidates named and the options repeated; never accepts", () => {
	const p = q(["Save the file", "Save the files", "Skip"]);
	const { s } = session();
	assert.deepEqual(parse(s, p, "save"), { kind: "unclear" });
	const text = say(s, p, false);
	assert.match(text, /Did you mean Save the file, or Save the files\?/);
	assert.match(text, /Option 1: Save the file/);
	assert.match(text, /Option 3: Skip/);
	assert.doesNotMatch(say(s, p), /Did you mean/); // preamble only once
});

test("unrecognized re-asks with the options repeated", () => {
	const p = q(["Alpha", "Beta"]);
	const { s } = session();
	assert.deepEqual(parse(s, p, "blah"), { kind: "unclear" });
	assert.match(say(s, p), /Sorry, I didn't get that\..*Option 1: Alpha.*Option 2: Beta/s);
});

test("non-destructive answers and cancel are accepted straight away", () => {
	const p = q(["Alpha", "Beta"]);
	const { s } = session();
	assert.deepEqual(parse(s, p, "beta"), { kind: "accept", answer: { kind: "options", indices: [1] } });
	assert.deepEqual(parse(s, p, "cancel"), { kind: "accept", answer: { kind: "cancel" } });
	assert.deepEqual(parse(s, perm("Allow bash: ls?"), "no"), { kind: "accept", answer: { kind: "no" } });
});
function perm(text: string): PromptDescriptor {
	return { id: "x", kind: "permission", text, options: [] };
}

test("destructive 'no' and 'cancel' on a destructive prompt are immediate (safe direction)", () => {
	const { s } = session();
	assert.deepEqual(parse(s, RM, "no"), { kind: "accept", answer: { kind: "no" } });
	assert.deepEqual(parse(s, RM, "cancel"), { kind: "accept", answer: { kind: "cancel" } });
});

test("config destructive words and confirm word are honoured", () => {
	const p = q(["Nuke the db", "Keep"]);
	const { s } = session({ destructiveWords: ["nuke"], confirmPhrase: "make it so" });
	assert.deepEqual(parse(s, p, "one"), { kind: "needs-confirm" });
	assert.match(say(s, p, true), /make it so nuke/);
	assert.deepEqual(parse(s, p, "make it so nuke", true), { kind: "accept", answer: { kind: "options", indices: [0] } });
});

// ---------------------------------------------------------------- describer

test("describer: en/fr/de/ja read the question and options, with how to answer", () => {
	const p = q(["Alpha", "Beta"], { text: "Which one?" });
	const text = (lang: string): string => createAnswerSession().describePrompt(p, { confirming: false, language: lang }).map((c) => c.text).join(" | ");
	assert.match(text("en"), /Which one\?.*Option 1: Alpha.*Option 2: Beta.*number or the name/);
	assert.match(text("fr"), /Option 1 : Alpha.*Option 2 : Beta.*numéro ou le nom/);
	assert.match(text("de"), /Option 1: Alpha.*Option 2: Beta.*Nummer oder den Namen/);
	assert.match(text("ja"), /1番、Alpha。.*2番、Beta。.*番号か選択肢/);
	assert.match(text("xx"), /Option 1: Alpha/); // unsupported language falls back to English
});

test("describer: yes/no prompt, multi-select and long text", () => {
	const d = (p: PromptDescriptor, lang = "en"): string => createAnswerSession().describePrompt(p, { confirming: false, language: lang }).map((c) => c.text).join(" ");
	assert.match(d(perm("Allow bash: ls?")), /Allow bash: ls\?.*Say yes or no\./);
	assert.match(d(perm("Allow bash: ls?"), "fr"), /Dites oui ou non/);
	assert.match(d(q(["A", "B", "C"], { multiSelect: true })), /pick several, like one and three/);
	const long = "x".repeat(900);
	const text = d(perm(`Run: ${long}`));
	assert.ok(text.length < 400, `long prompt text is shortened (${text.length})`);
	assert.match(text, /The rest is on screen/);
	assert.match(d(q(["a".repeat(500), "b"])), /…/);
});

test("describer: chunks are speakable (<= 300 chars, <= 120 for ja) with pauses between them", () => {
	const s = createAnswerSession();
	const p = q(Array.from({ length: 8 }, (_, i) => `Choice number ${i} with some words`), { text: "Pick a deployment target for the service. It matters." });
	const chunks = s.describePrompt(p, { confirming: false, language: "en" });
	assert.ok(chunks.length >= 2);
	assert.ok(chunks.every((c) => c.text.length <= 300));
	assert.ok(chunks.slice(0, -1).every((c) => (c.pauseAfterMs ?? 0) > 0));
	assert.equal(chunks.at(-1)!.pauseAfterMs, undefined);
	const ja = createAnswerSession().describePrompt(q(["あ".repeat(300)], { text: "選んでください" }), { confirming: false, language: "ja" });
	assert.ok(ja.every((c) => c.text.length <= 120));
});

test("describer: confirm request in every language names the exact phrase", () => {
	const p = q(["Keep", "Delete everything"]);
	for (const [lang, phrase] of [["en", "confirm delete"], ["fr", "confirme supprimer"], ["de", "bestätige löschen"], ["ja", "削除 確認"]] as const) {
		const ses = createAnswerSession();
		ses.parseAnswer(T("two"), p, { confirming: false });
		const text = ses.describePrompt(p, { confirming: true, language: lang }).map((c) => c.text).join(" ");
		assert.ok(text.includes(phrase), `${lang}: ${text}`);
	}
});

// ---------------------------------------------------------------- controller scenarios (fakes, no hardware)

function rig(over: { maxAnswerRetries?: number; declineOnGiveUp?: boolean; confirmTimeoutMs?: number } = {}) {
	const clock = new FakeClock();
	const listener = new FakeListener();
	const speaker = new FakeSpeaker();
	const trigger = new FakeTrigger();
	const surface = new FakeSurface();
	const notes: string[] = [];
	const sink: Sink = { send: () => {}, paste: () => {}, notify: (m) => void notes.push(m) };
	const answers = createAnswerSession({ now: clock.now, confirmTimeoutMs: over.confirmTimeoutMs });
	const c: Controller = createController({
		listener, speaker, trigger, surface, clock, sink, echoTailMs: 400,
		parseAnswer: answers.parseAnswer, describePrompt: answers.describePrompt,
		maxAnswerRetries: over.maxAnswerRetries, declineOnGiveUp: over.declineOnGiveUp,
	});
	/** Prompt read aloud to the end, tail passed: the mic is open. */
	const readPrompt = (): void => {
		speaker.finish();
		clock.advance(400);
	};
	const open = (p: PromptDescriptor): void => {
		c.enable();
		c.dispatch({ type: "agent-start" });
		surface.emit({ type: "open", prompt: p });
		readPrompt();
	};
	return { c, clock, listener, speaker, surface, notes, open, readPrompt };
}
const spoken = (r: ReturnType<typeof rig>): string => r.speaker.last.chunks.map((x) => x.text).join(" ");

test("scenario: question read, mic auto-opens, misheard, re-asked with options, answered", async () => {
	const r = rig();
	r.open(q(["Alpha", "Beta", "Gamma"]));
	assert.equal(r.c.state.phase, "answering");
	assert.match(spoken(r), /Which one\?.*Option 1: Alpha.*Option 3: Gamma/s);
	assert.deepEqual(r.listener.calls, ["start"]);

	r.listener.say("mmh pizza");
	assert.equal(r.c.state.phase, "asking");
	assert.match(spoken(r), /Sorry, I didn't get that\..*Option 2: Beta/s);
	assert.deepEqual(r.surface.submitted, []);

	r.readPrompt();
	assert.equal(r.c.state.phase, "answering");
	r.listener.say("the second one");
	await flush();
	assert.deepEqual(r.surface.submitted, [{ id: "p1", answer: { kind: "options", indices: [1] } }]);
	assert.equal(r.c.state.phase, "thinking");
});

test("scenario: ambiguity -> re-ask names both; a clear answer afterwards is accepted", async () => {
	const r = rig();
	r.open(q(["Save the file", "Save the files", "Skip"]));
	r.listener.say("save");
	assert.match(spoken(r), /Did you mean Save the file, or Save the files\?/);
	assert.equal(r.surface.submitted.length, 0);
	r.readPrompt();
	r.listener.say("skip");
	await flush();
	assert.deepEqual(r.surface.submitted.map((x) => x.answer), [{ kind: "options", indices: [2] }]);
});

test("scenario: destructive permission: bare yes is refused, wrong phrase re-asks, then the phrase is accepted", async () => {
	const r = rig({ maxAnswerRetries: 4 });
	r.open(RM);
	r.listener.say("yes");
	assert.equal(r.c.state.phase, "asking");
	assert.equal(r.c.state.confirming, true);
	assert.match(spoken(r), /confirm delete/);
	assert.deepEqual(r.surface.submitted, []);

	r.readPrompt();
	r.listener.say("yes");
	assert.match(spoken(r), /not the confirmation.*confirm delete/s);
	assert.deepEqual(r.surface.submitted, []);

	r.readPrompt();
	r.listener.say("confirm delete");
	await flush();
	assert.deepEqual(r.surface.submitted, [{ id: "rm", answer: { kind: "yes" } }]);
	assert.equal(r.c.state.phase, "thinking");
});

test("scenario: repeated wrong confirmations leave the prompt for the keyboard; nothing is ever submitted", () => {
	const r = rig({ maxAnswerRetries: 2 });
	r.open(RM);
	r.listener.say("yes"); // needs-confirm (not a retry)
	r.readPrompt();
	r.listener.say("yes"); // wrong 1
	assert.equal(r.c.state.phase, "asking");
	r.readPrompt();
	r.listener.say("sure, do it"); // wrong 2 -> budget spent
	assert.equal(r.c.state.phase, "idle");
	assert.deepEqual(r.surface.released, ["rm"]);
	assert.deepEqual(r.surface.submitted, []);
	assert.match(r.notes.at(-1)!, /left for the keyboard/);
});

test("scenario: retry budget spent -> left for keyboard (default) or declined (configured); never a guess", async () => {
	for (const decline of [false, true]) {
		const r = rig({ maxAnswerRetries: 2, declineOnGiveUp: decline });
		r.open(q(["Alpha", "Beta"]));
		r.listener.say("pizza");
		r.readPrompt();
		r.listener.say("banana");
		await flush();
		assert.equal(r.c.state.phase, "idle");
		if (decline) {
			assert.deepEqual(r.surface.submitted, [{ id: "p1", answer: { kind: "cancel" } }]);
			assert.deepEqual(r.surface.released, []);
			assert.match(r.notes.at(-1)!, /declined/);
		} else {
			assert.deepEqual(r.surface.submitted, []);
			assert.deepEqual(r.surface.released, ["p1"]);
			assert.match(r.notes.at(-1)!, /keyboard/);
		}
	}
	// a permission prompt is declined with "no"
	const r = rig({ maxAnswerRetries: 1, declineOnGiveUp: true });
	r.open(perm("Allow bash: ls?"));
	r.listener.say("hmm");
	await flush();
	assert.deepEqual(r.surface.submitted, [{ id: "x", answer: { kind: "no" } }]);
});

test("scenario: a failing decline falls back to the keyboard", async () => {
	const r = rig({ maxAnswerRetries: 1, declineOnGiveUp: true });
	r.surface.failSubmit = true;
	r.open(q(["Alpha", "Beta"]));
	r.listener.say("pizza");
	await flush();
	assert.deepEqual(r.surface.released, ["p1"]);
});

test("scenario: answering times out -> nothing accepted, prompt left for the keyboard", () => {
	const r = rig();
	r.open(q(["Alpha", "Beta"]));
	assert.equal(r.c.state.phase, "answering");
	r.clock.advance(60_000);
	assert.equal(r.c.state.phase, "idle");
	assert.deepEqual(r.surface.submitted, []);
	assert.deepEqual(r.surface.released, ["p1"]);
});

test("scenario: confirmation expires while the user is silent; late phrase is not accepted", async () => {
	const r = rig({ maxAnswerRetries: 5, confirmTimeoutMs: 20_000 });
	r.open(RM);
	r.listener.say("yes");
	r.readPrompt();
	r.clock.advance(25_000); // the answering watchdog is 60 s; the confirmation (20 s) is gone
	r.listener.say("confirm delete");
	await flush();
	assert.deepEqual(r.surface.submitted, []);
	assert.match(spoken(r), /timed out/);
});

test("scenario: keyboard answer while listening cancels voice handling; a late transcript does nothing", async () => {
	const r = rig({ maxAnswerRetries: 4 });
	r.open(RM);
	r.listener.say("yes"); // pending confirmation
	r.readPrompt();
	r.surface.emit({ type: "closed", id: "rm" }); // user answered on the keyboard
	assert.equal(r.c.state.phase, "thinking");
	assert.ok(r.listener.calls.includes("cancel"));
	r.listener.say("confirm delete"); // stray transcript
	await flush();
	assert.deepEqual(r.surface.submitted, []);
	// a new, harmless prompt is not poisoned by the old pending confirmation
	r.surface.emit({ type: "open", prompt: perm("Allow bash: ls?") });
	r.readPrompt();
	r.listener.say("confirm delete");
	assert.deepEqual(r.surface.submitted, []);
});

test("scenario: Transcript.confidence is never consulted (0.01 accepted, 1.0 garbage refused)", async () => {
	const r = rig();
	r.open(q(["Alpha", "Beta"]));
	r.listener.say("pizza", "en", 1);
	assert.equal(r.c.state.phase, "asking");
	assert.deepEqual(r.surface.submitted, []);
	r.readPrompt();
	r.listener.say("two", "en", 0.01);
	await flush();
	assert.deepEqual(r.surface.submitted, [{ id: "p1", answer: { kind: "options", indices: [1] } }]);
});

test("scenario: French answers with a French transcript language", async () => {
	const r = rig();
	r.open(q(["Garder", "Supprimer tout"]));
	r.listener.say("supprimer tout", "fr");
	assert.equal(r.c.state.confirming, true);
	assert.match(spoken(r), /confirme supprimer/);
	r.readPrompt();
	r.listener.say("je confirme supprimer", "fr");
	await flush();
	assert.deepEqual(r.surface.submitted.map((x) => x.answer), [{ kind: "options", indices: [1] }]);
});
