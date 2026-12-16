import { test } from "node:test";
import assert from "node:assert/strict";
import { detectLanguage, maxChunkChars } from "../core/speech/language.ts";

const cases: [string, string, string, string?][] = [
	["en prose", "I fixed the bug and the tests are passing now.", "en"],
	["fr prose", "J'ai corrigé le bogue et les tests passent maintenant.", "fr"],
	["de prose", "Ich habe den Fehler behoben und die Tests laufen jetzt durch.", "de"],
	["ja prose", "バグを修正しました。テストは成功しています。", "ja"],
	["ja kanji only", "修正完了", "ja"],
	["short fr via accent", "Terminé, voilà.", "fr"],
	["short de via umlaut", "Fertig, schön.", "de"],
	["mixed: english with a japanese word", "The word is 猫 which means cat and it is used a lot in the text here.", "en"],
	["mixed: japanese with english terms", "この関数は React の hook を使っています。", "ja"],
	["mixed: french with english term", "Le composant utilise un cache pour les requêtes, c'est pour ça que le build est rapide.", "fr"],
	["ambiguous short falls back to given", "OK", "de", "de"],
	["empty falls back to given", "", "fr", "fr"],
	["digits only fall back", "123 456", "ja", "ja"],
];
for (const [name, text, expected, fallback] of cases) {
	test(`detectLanguage: ${name}`, () => assert.equal(detectLanguage(text, fallback), expected));
}

test("detectLanguage fallback chain: first supported wins, else en", () => {
	assert.equal(detectLanguage("OK", undefined, "fr", "de"), "fr");
	assert.equal(detectLanguage("OK", "xx", "de"), "de");
	assert.equal(detectLanguage("OK"), "en");
});

test("maxChunkChars", () => {
	assert.equal(maxChunkChars("en"), 300);
	assert.equal(maxChunkChars("ja"), 120);
});

// ---- ticket 09: table-driven detection incl. short / numeric / code-only / mixed strings
import { scoreLanguage, segmentByLanguage } from "../core/speech/language.ts";

const table: [string, string, string | undefined, string][] = [
	// [name, text, fallback, expected]
	["en short yes", "Yes, that works.", "fr", "en"],
	["fr short oui", "Oui, c'est fait.", "en", "fr"],
	["fr elision only", "J'ai fini.", "en", "fr"],
	["de short ja", "Ja, das ist gut.", "en", "de"],
	["de short danke", "Danke, bitte sehr.", "en", "de"],
	["ja short", "完了しました。", "en", "ja"],
	["ja hiragana only", "ありがとう", "en", "ja"],
	["numbers only -> fallback fr", "42 17.5 100%", "fr", "fr"],
	["numbers only -> fallback ja", "2026-10-12", "ja", "ja"],
	["code only -> fallback de", "src/app.ts:42 foo_bar(baz)", "de", "de"],
	["identifier only -> fallback", "useEffect", "fr", "fr"],
	["unsupported fallback ignored", "123", "zh", "en"],
	["fr with english identifiers", "La fonction parseConfig lit handsfree.json et retourne un objet pour les tests.", "en", "fr"],
	["de with english identifiers", "Die Funktion getUserById gibt null zurück, wenn der Benutzer nicht existiert.", "en", "de"],
	["ja with english identifiers", "parseConfig 関数は handsfree.json を読み込みます。", "en", "ja"],
	["en with a French word", "The word voilà is used in the sentence that we have here.", "fr", "en"],
];
for (const [name, text, fb, expected] of table) {
	test(`detect (table): ${name}`, () => assert.equal(detectLanguage(text, fb), expected));
}

test("scoreLanguage: no evidence -> undefined language, zero strength", () => {
	for (const t of ["", "   ", "123", "foo_bar()", "OK"]) { const r = scoreLanguage(t); assert.deepEqual([r.language, r.strength], [undefined, 0], t); }
	const fr = scoreLanguage("Le chat est sur la table.");
	assert.equal(fr.language, "fr");
	assert.ok(fr.strength >= 2);
});

test("segmentByLanguage: single language stays one segment", () => {
	assert.deepEqual(segmentByLanguage("I fixed the bug. All the tests are passing now.", "fr"), [
		{ text: "I fixed the bug. All the tests are passing now.", language: "en" },
	]);
});

test("segmentByLanguage: french sentence + english sentence -> two segments, in order", () => {
	const segs = segmentByLanguage("J'ai corrigé le bogue dans le parseur. The error was: this is not a function. Les tests passent maintenant.", "en");
	assert.deepEqual(segs.map((s) => s.language), ["fr", "en", "fr"]);
	assert.equal(segs.map((s) => s.text).join(" "), "J'ai corrigé le bogue dans le parseur. The error was: this is not a function. Les tests passent maintenant.");
});

test("segmentByLanguage: weak sentences (code, numbers, 'OK') inherit the previous language, leading ones the next", () => {
	const segs = segmentByLanguage("42. Le test est terminé et il passe. foo_bar(). OK.", "en");
	assert.deepEqual(segs.map((s) => s.language), ["fr"]);
	assert.equal(segs[0]!.text, "42. Le test est terminé et il passe. foo_bar(). OK.");
});

test("segmentByLanguage: ja + en mixed splits by script", () => {
	const segs = segmentByLanguage("修正が完了しました。The tests are passing and the build is green now。", "en");
	assert.deepEqual(segs.map((s) => s.language), ["ja", "en"]);
});

test("segmentByLanguage: nothing decisive -> one segment in the fallback language; empty -> none", () => {
	assert.deepEqual(segmentByLanguage("42. foo_bar().", "ja"), [{ text: "42. foo_bar().", language: "ja" }]);
	assert.deepEqual(segmentByLanguage("  ", "ja"), []);
});

test("segmentByLanguage: a lone strong minority sentence is kept, but an identifier inside a sentence does not split it", () => {
	const segs = segmentByLanguage("Je lance npm install puis je corrige the parseConfig function dans le fichier.", "en");
	assert.equal(segs.length, 1);
	assert.equal(segs[0]!.language, "fr");
});
