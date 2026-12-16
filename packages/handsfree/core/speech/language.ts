/** Pure script/stopword language detection for en/fr/de/ja, plus per-language speech constants. */
import type { Language } from "../types.ts";

export const SUPPORTED_LANGUAGES = ["en", "fr", "de", "ja"] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export function isSupported(l: string | undefined): l is SupportedLanguage {
	return !!l && (SUPPORTED_LANGUAGES as readonly string[]).includes(l);
}

/** Max characters per TTS chunk (ja has no spaces and is slower per char). */
export const maxChunkChars = (language: Language): number => (language === "ja" ? 120 : 300);

const STOPWORDS: Record<"en" | "fr" | "de", ReadonlySet<string>> = {
	en: new Set("the a an and or of to in is are was were be it that this for with on as at by not you i we they have has had do does did will would can could should from but if so there what which when how yes thanks hello".split(" ")),
	fr: new Set("le la les un une des et ou de du en est sont était être il elle ce cette ces pour avec sur dans par pas vous je nous ils ont a ai avait fait sera peut que qui quand comment mais si il y au aux ne se oui non merci bonjour".split(" ")),
	de: new Set("der die das ein eine und oder von zu in ist sind war waren es dass für mit auf als bei nicht sie ich wir haben hat hatte wird kann aber wenn so da was welche wie den dem des im am nur auch ja nein danke bitte hallo sehr gut".split(" ")),
};
// Accents are weak but decisive hints on short text.
const FR_CHARS = /[éèêàùçâîôûëï]/g;
const DE_CHARS = /[äöüß]/g;
// French elision (c'est, j'ai, l'API, qu'il): a strong French hint that stopword lists miss.
const FR_ELISION = /(?<![a-zà-ÿ])(?:[cjldnsmt]|qu)['’](?=[a-zà-ÿ])/g;
const KANA = /[\u3040-\u30ff\uff66-\uff9f]/g;
const HAN = /[\u4e00-\u9fff]/g;
const LATIN = /[A-Za-z\u00c0-\u00ff]/g;

const count = (s: string, re: RegExp): number => s.match(re)?.length ?? 0;

export interface LanguageScore {
	/** Undefined when the text carries no usable evidence (empty, numbers, code, a tie). */
	language: "en" | "fr" | "de" | "ja" | undefined;
	/** Evidence margin: Latin = stopword/accent lead over the runner-up; ja = number of kana + Han characters. */
	strength: number;
	/** Number of Latin words (for the short-sentence rule in segmentation). */
	words: number;
}

/** Scores `text`; the building block of `detectLanguage` and `segmentByLanguage`. Pure. */
export function scoreLanguage(text: string): LanguageScore {
	const kana = count(text, KANA);
	const han = count(text, HAN);
	const latin = count(text, LATIN);
	// Japanese is dense (one character carries a syllable or a word): compare it with Latin letters at 3:1, so an
	// English identifier inside a Japanese sentence stays Japanese, but a Japanese quote in a long French reply does not win.
	if (kana > 0 && (kana + han) * 3 >= latin) return { language: "ja", strength: kana + han, words: 0 };
	if (kana === 0 && han > 0 && han * 2 >= latin) return { language: "ja", strength: han, words: 0 };
	const lower = text.toLowerCase();
	const elisions = count(lower, FR_ELISION);
	const words = lower.replace(FR_ELISION, " ").match(/[a-zà-ÿ]+/g) ?? [];
	const score = { en: 0, fr: elisions, de: 0 };
	for (const w of words) for (const l of ["en", "fr", "de"] as const) if (STOPWORDS[l].has(w)) score[l]++;
	score.fr += count(lower, FR_CHARS) * 0.5;
	score.de += count(lower, DE_CHARS) * 0.5;
	const ranked = (["en", "fr", "de"] as const).map((l) => [l, score[l]] as const).sort((a, b) => b[1] - a[1]);
	const [best, second] = [ranked[0]!, ranked[1]!];
	if (best[1] === 0 || best[1] === second[1]) return { language: undefined, strength: 0, words: words.length };
	return { language: best[0], strength: best[1] - second[1], words: words.length };
}

/** Detects the language of `text`; returns the first supported entry of `fallbacks` when the text is too short/ambiguous. */
export function detectLanguage(text: string, ...fallbacks: (Language | undefined)[]): Language {
	return scoreLanguage(text).language ?? fallbacks.find(isSupported) ?? "en";
}

export interface LanguageSegment {
	text: string;
	language: Language;
}

/** Enough evidence for a sentence to carry its own language: a 2-point lead, or any lead in a very short sentence. */
const isDecisive = (s: LanguageScore): boolean => s.language !== undefined && (s.strength >= 2 || (s.strength >= 1 && s.words <= 5));

function sentencesOf(text: string): string[] {
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		return [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)].map((s) => s.segment.trim()).filter(Boolean);
	}
	return text.match(/[^.!?。！？]+(?:[.!?。！？]+["')\]」』]*|$)\s*/g)?.map((s) => s.trim()).filter(Boolean) ?? [text];
}

/**
 * Splits a reply into consecutive per-language segments, sentence by sentence. A sentence keeps its own language only
 * with decisive evidence; code, numbers, "OK" and other weak sentences join the previous segment (leading ones the
 * next). Identifiers inside a sentence never split it. Nothing decisive at all -> one segment in the first
 * supported fallback (en last).
 */
export function segmentByLanguage(text: string, ...fallbacks: (Language | undefined)[]): LanguageSegment[] {
	const trimmed = text.trim();
	if (!trimmed) return [];
	const sentences = sentencesOf(trimmed.replace(/\s+/g, " "));
	const own = sentences.map((s) => {
		const sc = scoreLanguage(s);
		return isDecisive(sc) ? sc.language! : undefined;
	});
	if (own.every((l) => l === undefined)) return [{ text: trimmed, language: detectLanguage(trimmed, ...fallbacks) }];
	if (own.every((l) => l === own.find((x) => x !== undefined))) return [{ text: trimmed, language: own.find((x) => x !== undefined)! }];
	const assigned: Language[] = [];
	let prev: Language | undefined;
	for (let i = 0; i < own.length; i++) {
		prev = own[i] ?? prev ?? own.slice(i).find((l) => l !== undefined);
		assigned.push(prev!);
	}
	const out: LanguageSegment[] = [];
	sentences.forEach((s, i) => {
		const last = out[out.length - 1];
		if (last && last.language === assigned[i]) last.text += (last.language === "ja" ? "" : " ") + s;
		else out.push({ text: s, language: assigned[i]! });
	});
	return out;
}
