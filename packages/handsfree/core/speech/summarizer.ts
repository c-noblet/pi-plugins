/**
 * Summarizer strategies: (cleaned reply, language) -> one short spoken text.
 * Rule-based is the default and the fallback; `preferSpokenLine` puts the model-written
 * line first. Add further strategies (e.g. LLM) by implementing `Summarizer`.
 */
import type { Language } from "../types.ts";
import { splitSentences } from "./chunker.ts";
import type { CleanedReply } from "./clean.ts";

export interface SummaryInput extends CleanedReply {
	language: Language;
	/** Model-written spoken line, when the reply carried one. */
	spokenLine?: string;
}

export type Summarizer = (input: SummaryInput) => string;

export interface RuleBasedOptions {
	maxChars?: number;
	maxSentences?: number;
}

const ELISION: Record<string, { one: string; many: string }> = {
	en: { one: "And one more line of code.", many: "And {n} more lines of code." },
	fr: { one: "Et une ligne de code de plus.", many: "Et {n} lignes de code de plus." },
	de: { one: "Und eine weitere Zeile Code.", many: "Und {n} weitere Zeilen Code." },
	ja: { one: "ほかにコードが1行あります。", many: "ほかにコードが{n}行あります。" },
};

export function elisionPhrase(codeLines: number, language: Language): string {
	if (codeLines <= 0) return "";
	const p = ELISION[language] ?? ELISION.en!;
	return codeLines === 1 ? p.one : p.many.replace("{n}", String(codeLines));
}

/** Cuts at the last word boundary within `max` and ends with a full stop (used only when one sentence alone is too long). */
function clip(sentence: string, max: number, language: Language): string {
	if (sentence.length <= max) return sentence;
	const head = sentence.slice(0, max);
	const cut = language === "ja" ? head : head.slice(0, Math.max(head.lastIndexOf(" "), 1));
	return `${cut.replace(/[\s,;:、，]+$/, "")}${language === "ja" ? "。" : "."}`;
}

export function ruleBasedSummarizer(opts: RuleBasedOptions = {}): Summarizer {
	const maxChars = opts.maxChars ?? 220;
	const maxSentences = opts.maxSentences ?? 3;
	return ({ prose, codeLines, language }) => {
		if (!prose) return "";
		const sentences = prose.split(/\n{2,}/).flatMap((p) => splitSentences(p, language));
		const picked: string[] = [];
		let used = 0;
		for (const s of sentences) {
			const cost = s.length + (picked.length && language !== "ja" ? 1 : 0);
			if (picked.length >= maxSentences) break;
			if (picked.length > 0 && used + cost > maxChars) break;
			picked.push(picked.length === 0 ? clip(s, maxChars, language) : s);
			used += cost;
		}
		const joiner = language === "ja" ? "" : " ";
		const parts = [picked.join(joiner)];
		const elision = elisionPhrase(codeLines, language);
		if (elision) parts.push(elision);
		return parts.join(joiner);
	};
}

/** Uses the model's spoken line when present, else `fallback`. */
export function preferSpokenLine(fallback: Summarizer): Summarizer {
	return (input) => input.spokenLine?.trim() || fallback(input);
}
