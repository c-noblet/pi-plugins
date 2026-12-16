import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePromptAnswer, type ParseResult } from "../core/answer/parse.ts";
import type { PromptAnswer, PromptDescriptor, PromptOption } from "../core/types.ts";

const q = (labels: (string | PromptOption)[], over: Partial<PromptDescriptor> = {}): PromptDescriptor => ({
	id: "p",
	kind: "question",
	text: "Which one?",
	options: labels.map((l) => (typeof l === "string" ? { label: l } : l)),
	...over,
});
const perm = (text = "Run ls?", over: Partial<PromptDescriptor> = {}): PromptDescriptor => ({ id: "p", kind: "permission", text, options: [], ...over });

const ABC = q(["Alpha", "Beta", "Gamma"]);
const MULTI = q(["Alpha", "Beta", "Gamma"], { multiSelect: true });

type Expect =
	| { o: "parsed"; a: PromptAnswer; destructive?: boolean }
	| { o: "ambiguous" }
	| { o: "unrecognized" }
	| { o: "cancel" };
const opt = (...indices: number[]): Expect => ({ o: "parsed", a: { kind: "options", indices } });
const YES: Expect = { o: "parsed", a: { kind: "yes" } };
const NO: Expect = { o: "parsed", a: { kind: "no" } };
const AMB: Expect = { o: "ambiguous" };
const UNREC: Expect = { o: "unrecognized" };
const CANCEL: Expect = { o: "cancel" };

function check(r: ParseResult, e: Expect, label: string): void {
	assert.equal(r.outcome, e.o, `${label}: got ${JSON.stringify(r)}`);
	if (e.o === "parsed" && r.outcome === "parsed") {
		assert.deepEqual(r.answer, e.a, label);
		if (e.destructive !== undefined) assert.equal(r.destructive, e.destructive, `${label}: destructive`);
	}
}

function table(name: string, prompt: PromptDescriptor, rows: [string, Expect][]): void {
	test(name, () => {
		for (const [utterance, expected] of rows) check(parsePromptAnswer(utterance, prompt), expected, JSON.stringify(utterance));
	});
}

// ---------------------------------------------------------------- yes / no (permission style), per language

table("yes/no: english", perm(), [
	["yes", YES], ["Yes.", YES], ["yeah", YES], ["yep", YES], ["sure", YES], ["okay", YES], ["OK!", YES], ["go ahead", YES], ["yes please", YES],
	["of course", YES], ["do it", YES], ["allow", YES], ["approve", YES],
	["no", NO], ["No.", NO], ["nope", NO], ["nah", NO], ["no thanks", NO], ["deny", NO], ["don't", NO], ["do not", NO], ["not now", NO],
	["no, don't", NO], ["no don't do it", NO], ["don't do it", NO], ["never", NO],
]);

table("yes/no: french", perm(), [
	["oui", YES], ["Oui.", YES], ["ouais", YES], ["d'accord", YES], ["bien sûr", YES], ["vas-y", YES], ["oui s'il vous plaît", YES],
	["non", NO], ["Non.", NO], ["non merci", NO], ["pas du tout", NO], ["jamais", NO], ["surtout pas", NO], ["non, ne fais pas ça", NO],
]);

table("yes/no: german", perm(), [
	["ja", YES], ["Ja.", YES], ["jawohl", YES], ["klar", YES], ["genau", YES], ["natürlich", YES], ["in Ordnung", YES], ["ja bitte", YES],
	["nein", NO], ["Nein.", NO], ["nee", NO], ["niemals", NO], ["nein danke", NO], ["lieber nicht", NO], ["auf keinen Fall", NO],
]);

table("yes/no: japanese", perm(), [
	["はい", YES], ["もちろん", YES], ["はい。", YES], ["ええ", YES], ["うん", YES], ["了解", YES], ["いいですよ", YES], ["お願いします", YES], ["はい、お願いします", YES],
	["いいえ", NO], ["いいえ。", NO], ["いや", NO], ["だめ", NO], ["ダメです", NO], ["違う", NO], ["しないで", NO],
]);

table("yes/no: adversarial (hedges, contradictions, noise) is never a bare yes/no", perm(), [
	["yes but", AMB], ["yes, but only the first", AMB], ["yeah actually wait", AMB], ["maybe", AMB], ["I think so", AMB], ["yes or no", AMB],
	["yes no", AMB], ["yes, don't", AMB], ["no, yes", AMB], ["yes, never mind", AMB], ["yes, not that", AMB],
	["oui mais", AMB], ["oui, peut-être", AMB], ["ja aber", AMB], ["ja, vielleicht", AMB], ["はいでも", AMB], ["たぶんはい", AMB],
	["yes, go ahead and delete it all", UNREC], ["no way I'd say yes", AMB], ["uh", UNREC], ["hmm", UNREC], ["", UNREC], ["...", UNREC], ["   ", UNREC],
	["the weather is nice", UNREC], ["repeat that", UNREC], ["what", UNREC], ["pardon", UNREC], ["wie bitte", UNREC], ["もう一度", UNREC],
	["don't cancel", AMB], ["no, cancel", CANCEL],
]);

// ---------------------------------------------------------------- cancel

table("cancel: all languages", ABC, [
	["cancel", CANCEL], ["Cancel.", CANCEL], ["never mind", CANCEL], ["stop", CANCEL], ["forget it", CANCEL], ["abort", CANCEL],
	["annule", CANCEL], ["annuler", CANCEL], ["laisse tomber", CANCEL], ["tant pis", CANCEL],
	["abbrechen", CANCEL], ["vergiss es", CANCEL], ["stopp", CANCEL],
	["キャンセル", CANCEL], ["やめて", CANCEL], ["中止", CANCEL],
	["cancel the second one", AMB], ["cancel two", AMB], ["yes cancel", AMB],
]);

// ---------------------------------------------------------------- numbers

table("numbers: english incl. Whisper quirks", ABC, [
	["one", opt(0)], ["One.", opt(0)], ["won", opt(0)], ["1", opt(0)], ["1.", opt(0)], ["two", opt(1)], ["to", opt(1)], ["too", opt(1)], ["2", opt(1)],
	["three", opt(2)], ["3", opt(2)], ["number two", opt(1)], ["option 3", opt(2)], ["option three", opt(2)], ["number one", opt(0)],
	["the first one", opt(0)], ["first", opt(0)], ["the second option", opt(1)], ["second", opt(1)], ["the third", opt(2)], ["3rd", opt(2)], ["the last one", opt(2)], ["last", opt(2)],
	["I'll take option two", opt(1)], ["go with the second one", opt(1)], ["number 2 please", opt(1)], ["option for", UNREC], ["four", UNREC],
	["#2", opt(1)], ["two please", opt(1)], ["yes, two", opt(1)],
]);

table("numbers: french", ABC, [
	["un", opt(0)], ["une", opt(0)], ["1", opt(0)], ["deux", opt(1)], ["trois", opt(2)], ["numéro deux", opt(1)], ["l'option deux", opt(1)],
	["la deuxième", opt(1)], ["le premier", opt(0)], ["la première option", opt(0)], ["la troisième", opt(2)], ["le dernier", opt(2)], ["la seconde", opt(1)],
	["je prends le deux", opt(1)], ["deux s'il vous plaît", opt(1)], ["2e", opt(1)], ["quatre", UNREC],
]);

table("numbers: german", ABC, [
	["eins", opt(0)], ["ein", opt(0)], ["zwei", opt(1)], ["zwo", opt(1)], ["drei", opt(2)], ["Nummer zwei", opt(1)], ["Option drei", opt(2)],
	["die zweite", opt(1)], ["die erste Option", opt(0)], ["die dritte", opt(2)], ["die letzte", opt(2)], ["ich nehme zwei", opt(1)], ["zwei bitte", opt(1)], ["vier", UNREC],
]);

table("numbers: japanese", ABC, [
	["1", opt(0)], ["一", opt(0)], ["二", opt(1)], ["三", opt(2)], ["2番", opt(1)], ["二番", opt(1)], ["二番目", opt(1)], ["二番目をお願いします", opt(1)],
	["一つ目", opt(0)], ["三つ目", opt(2)], ["にばん", UNREC], ["最後", opt(2)], ["さん", opt(2)], ["二番でお願いします", opt(1)], ["２番", opt(1)], ["四", UNREC],
]);

table("numbers: partial / compound numbers are never read as their last digit", ABC, [
	["twenty one", UNREC], ["twenty", UNREC], ["thirty two", UNREC], ["one hundred", UNREC], ["twelve", UNREC], ["21", UNREC], ["12", UNREC], ["0", UNREC],
	["vingt et un", UNREC], ["vingt-deux", UNREC], ["einundzwanzig", UNREC], ["二十一", UNREC], ["十二", UNREC],
	["one two", AMB], ["1 2", AMB], ["one or two", AMB], ["one and two", AMB], ["all of them", AMB], ["both", AMB],
	["not two", AMB], ["no, two", AMB], ["don't pick three", AMB], ["nicht zwei", AMB], ["pas deux", AMB], ["二番じゃない", UNREC],
	["go to three", opt(2)], ["for", UNREC],
]);

// ---------------------------------------------------------------- multi-select

table("multi-select: lists", MULTI, [
	["one and three", opt(0, 2)], ["1 and 3", opt(0, 2)], ["one, three", opt(0, 2)], ["1 3", opt(0, 2)], ["one three", opt(0, 2)], ["three and one", opt(0, 2)],
	["first and third", opt(0, 2)], ["one and two and three", opt(0, 1, 2)], ["all", opt(0, 1, 2)], ["all of them", opt(0, 1, 2)], ["both", opt(0, 1, 2)],
	["un et trois", opt(0, 2)], ["eins und drei", opt(0, 2)], ["一と三", opt(0, 2)], ["一、三", opt(0, 2)], ["tout", opt(0, 1, 2)], ["alle", opt(0, 1, 2)], ["全部", opt(0, 1, 2)],
	["alpha and gamma", opt(0, 2)], ["alpha, beta", opt(0, 1)], ["two", opt(1)], ["one and four", UNREC], ["one and twenty", UNREC], ["one and", opt(0)],
	["one but not three", AMB], ["one or three", AMB], ["one and something", UNREC],
]);

table("single-select: several answers are ambiguous, never the first", ABC, [
	["alpha and gamma", AMB], ["one and three", AMB], ["all", AMB], ["tous", AMB], ["alle", AMB],
]);

// ---------------------------------------------------------------- labels

const LANGS = q(["Use TypeScript", "Use JavaScript", "Use Rust"]);
table("labels: fuzzy match", LANGS, [
	["typescript", opt(0)], ["TypeScript.", opt(0)], ["use typescript", opt(0)], ["javascript", opt(1)], ["java script", opt(1)], ["type script", opt(0)], ["rust", opt(2)],
	["use rust please", opt(2)], ["I'll go with rust", opt(2)], ["the rust one", opt(2)], ["typescript please", opt(0)], ["yes, typescript", opt(0)], ["Use TypeScript", opt(0)],
	["typescrip", opt(0)], ["javascipt", opt(1)], ["ruts", UNREC], ["python", UNREC], ["use", UNREC], ["script", UNREC], ["something", UNREC],
	["no, typescript", AMB], ["not typescript", AMB], ["don't use rust", AMB], ["typescript but only for tests", AMB], ["typescript or rust", AMB], ["typescript and rust", AMB],
]);

const PKG = q(["npm", "pnpm", "yarn"]);
table("labels: near-homophones stay distinct, exact wins", PKG, [
	["npm", opt(0)], ["pnpm", opt(1)], ["yarn", opt(2)], ["p n p m", opt(1)], ["yarn please", opt(2)], ["nom", UNREC], ["np", UNREC],
]);

const FAST = q(["Option A: fast", "Option B: faster"]);
table("labels: two close labels are ambiguous only when really close", FAST, [
	["fast", opt(0)], ["faster", opt(1)], ["option b", opt(1)], ["a", UNREC],
]);
table("labels: two near-equal matches are ambiguous", q(["Save the file", "Save the files"]), [["save the file", opt(0)], ["save", AMB], ["save files", opt(1)], ["save the file", opt(0)]]);

table("labels: french / german / japanese", q(["Utiliser TypeScript", "Utiliser Rust"]), [["typescript", opt(0)], ["rust s'il vous plaît", opt(1)], ["utilise rust", opt(1)]]);
table("labels: german", q(["Datei speichern", "Datei verwerfen"]), [["speichern", opt(0)], ["Datei speichern bitte", opt(0)], ["die Datei", AMB]]);
table("labels: japanese", q(["ファイルを保存", "ファイルを閉じる", "キャンセルして戻る"]), [
	["ファイルを保存", opt(0)], ["保存", opt(0)], ["保存してください", opt(0)], ["閉じる", opt(1)], ["ファイルを閉じてください", opt(1)], ["ファイル", AMB], ["削除", UNREC], ["猫", UNREC],
]);

// ---------------------------------------------------------------- option names that contain yes / no / cancel / numbers

const POLARITY = q(["Yes, apply it", "No, keep it", "Not now"]);
table("labels: options whose names contain yes/no", POLARITY, [
	["yes", opt(0)], ["no", AMB], ["no, keep it", opt(1)], ["yes, apply it", opt(0)], ["apply it", opt(0)], ["keep it", opt(1)], ["not now", opt(2)], ["don't", AMB],
	["one", opt(0)], ["three", opt(2)], ["oui", opt(0)], ["nein", AMB], ["cancel", CANCEL],
]);
table("labels: several affirmative options make a bare yes ambiguous", q(["Allow once", "Allow always", "Deny"], { kind: "permission" }), [
	["yes", AMB], ["allow", AMB], ["allow once", opt(0)], ["always", opt(1)], ["no", opt(2)], ["deny", opt(2)], ["three", opt(2)],
]);
table("labels: an option literally named yes / cancel / one", q(["Yes", "No", "Cancel"]), [["yes", opt(0)], ["no", opt(1)], ["cancel", opt(2)], ["Cancel.", opt(2)], ["two", opt(1)]]);
table("labels: numeric labels", q(["2", "10", "3"]), [["2", opt(0)], ["10", opt(1)], ["two", opt(1)], ["three", opt(2)]]);
table("labels: yes/no that is not offered is not guessed", ABC, [["yes", UNREC], ["no", UNREC], ["ok", UNREC], ["no, don't", UNREC]]);

// ---------------------------------------------------------------- free text

table("free text", q(["Alpha", "Beta"]), [
	["something else: use rust", { o: "parsed", a: { kind: "freetext", text: "use rust" } }],
	["Something else, use Rust.", { o: "parsed", a: { kind: "freetext", text: "use Rust." } }],
	["something else", UNREC],
	["something else:", UNREC],
	["autre chose : utilise rust", { o: "parsed", a: { kind: "freetext", text: "utilise rust" } }],
	["etwas anderes: nimm rust", { o: "parsed", a: { kind: "freetext", text: "nimm rust" } }],
	["その他: ラストを使う", { o: "parsed", a: { kind: "freetext", text: "ラストを使う" } }],
	["none of these, write a new one", { o: "parsed", a: { kind: "freetext", text: "write a new one" } }],
]);
test("free text is not offered on permission prompts", () => {
	check(parsePromptAnswer("something else: rm -rf /", perm()), UNREC, "permission");
});

// ---------------------------------------------------------------- destructive classification of parsed answers

test("destructive: flagged options, vocabulary, prompt hint", () => {
	const dest = (p: PromptDescriptor, u: string): boolean => {
		const r = parsePromptAnswer(u, p);
		assert.equal(r.outcome, "parsed", u);
		return r.outcome === "parsed" && r.destructive;
	};
	assert.equal(dest(q(["Keep", "Delete everything"]), "two"), true);
	assert.equal(dest(q(["Keep", "Delete everything"]), "keep"), false);
	assert.equal(dest(q(["Keep", { label: "Clean up", destructive: true }]), "two"), true);
	assert.equal(dest(q(["Garder", "Supprimer tout"]), "deux"), true);
	assert.equal(dest(q(["Behalten", "Alles löschen"]), "zwei"), true);
	assert.equal(dest(q(["残す", "全部削除"]), "二番"), true);
	assert.equal(dest(q(["Overwrite file", "Rename"]), "one"), true);
	assert.equal(dest(q(["Force push", "Normal push"]), "one"), true);
	assert.equal(dest(q(["Reset hard", "Stash"]), "one"), true);
	assert.equal(dest(q(["Discard changes", "Commit"]), "discard changes"), true);
	// yes/no prompts: destructive text or flag makes "yes" destructive, never "no"
	assert.equal(dest(perm("Allow bash: rm -rf build?"), "yes"), true);
	assert.equal(dest(perm("Allow bash: git push --force?"), "yes"), true);
	assert.equal(dest(perm("Allow bash: git push -f origin main?"), "yes"), true);
	assert.equal(dest(perm("Allow bash: ls?"), "yes"), false);
	assert.equal(dest(perm("Run this?", { destructive: true }), "yes"), true);
	assert.equal(dest(perm("Allow bash: rm -rf build?"), "no"), false);
	assert.equal(dest(q(["Yes", "No"], { text: "Delete the file?" }), "yes"), true);
	assert.equal(dest(q(["Yes", "No"], { text: "Delete the file?" }), "no"), false);
	assert.equal(dest(q(["Go", "Stop"], { destructive: true }), "go"), true);
	assert.equal(dest(q(["Go", "No"], { destructive: true }), "no"), false);
	// cancel and free text are never destructive
	assert.equal(parsePromptAnswer("cancel", q(["Delete it", "Keep"])).outcome, "cancel");
	// custom vocabulary
	const r = parsePromptAnswer("one", q(["Nuke the db", "Keep"]), { destructiveWords: ["nuke"] });
	assert.equal(r.outcome === "parsed" && r.destructive, true);
	const r2 = parsePromptAnswer("one", q(["Nuke the db", "Keep"]));
	assert.equal(r2.outcome === "parsed" && r2.destructive, false);
});

table("destructive labels: a confirm phrase on a fresh question still only selects (never confirms)", q(["Keep", "Delete everything"]), [
	["confirm delete", { o: "parsed", a: { kind: "options", indices: [1] }, destructive: true }],
	["delete", { o: "parsed", a: { kind: "options", indices: [1] }, destructive: true }],
	["keep", { o: "parsed", a: { kind: "options", indices: [0] }, destructive: false }],
	["don't delete", AMB], ["confirm", UNREC], ["I have no idea", UNREC],
]);

test("the parser ignores Transcript.confidence entirely (it takes no such input)", () => {
	assert.equal(parsePromptAnswer.length >= 2, true);
	// same utterance, same result: there is no confidence parameter to vary
	assert.deepEqual(parsePromptAnswer("two", ABC), parsePromptAnswer("two", ABC));
});

test("results are deterministic and never throw on odd input", () => {
	for (const u of ["", " ", "\n", "💥", "((((", "a".repeat(5000), "one ".repeat(300), "\u0000", "ｉｔ", "１２３", "‐", "'", "' ' '"]) {
		assert.doesNotThrow(() => parsePromptAnswer(u, ABC), JSON.stringify(u).slice(0, 20));
		assert.doesNotThrow(() => parsePromptAnswer(u, perm()));
		assert.doesNotThrow(() => parsePromptAnswer(u, q([])));
	}
});
