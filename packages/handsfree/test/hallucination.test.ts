import { test } from "node:test";
import assert from "node:assert/strict";
import { isHallucination } from "../adapters/desktop/hallucination.ts";

const GARBAGE = [
	"", "   ", ".", "Thank you.", "thank you", "Thanks for watching!", "  You ", "Bye.", "[BLANK_AUDIO]", "Merci.",
	"Vielen Dank.", "ご視聴ありがとうございました", "ok ok ok ok", "1/2 1/2 1/2 1/2", "yes no yes no yes no", "Music",
	"Sous-titrage Société Radio-Canada",
];
const REAL = [
	"Thank you for the explanation, now open the file", "list the files in this directory", "yes", "no", "merci beaucoup pour l'aide",
	"yeah yeah yeah", "ouvre le fichier readme", "Zeig mir die Datei", "テストを実行して",
];

test("drops empty / thank-you style / loop garbage", () => {
	for (const g of GARBAGE) assert.equal(isHallucination(g), true, JSON.stringify(g));
});

test("keeps genuine short and long utterances", () => {
	for (const r of REAL) assert.equal(isHallucination(r), false, r);
});
