/**
 * Fuzzy matching of a spoken utterance against option labels. Pure.
 *
 * Latin text: token-level matching (exact, prefix, edit distance) weighted by how distinctive each
 * label token is, plus a whole-string compact comparison so "java script" still finds "JavaScript".
 * Japanese/CJK: containment and character-bigram Dice. Scores are 0..1; the caller applies thresholds.
 */
import { fold, hasCjk } from "./lexicon.ts";

export const ACCEPT_SCORE = 0.62;
/** A runner-up this close to the winner (and itself plausible) makes the answer ambiguous. */
export const AMBIGUOUS_MARGIN = 0.15;
export const PLAUSIBLE_SCORE = 0.5;

const STOP = new Set([
	"the", "an", "to", "of", "in", "on", "for", "with", "and", "or", "use", "using", "it", "this", "that", "my", "your",
	"le", "la", "les", "un", "une", "de", "du", "des", "et", "ou", "pour", "avec", "utiliser", "utilise", "utilisez", "ce", "cette",
	"der", "die", "das", "ein", "eine", "und", "oder", "fur", "mit", "zu", "verwenden", "verwende", "nutzen", "nutze", "benutze",
]);

export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a) return b.length;
	if (!b) return a.length;
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) {
			cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
		prev = cur;
	}
	return prev[b.length]!;
}

const ratio = (a: string, b: string): number => (a || b ? 1 - levenshtein(a, b) / Math.max(a.length, b.length) : 1);

/** Folded content words of a text (apostrophes dropped, stop words removed unless nothing else remains). */
export function contentWords(text: string): string[] {
	const all = fold(text).replace(/'/g, "").split(" ").filter(Boolean);
	const kept = all.filter((w) => !STOP.has(w));
	return kept.length > 0 ? kept : all;
}

/** Folded text without spaces: the form compared for exact equality. */
export const compact = (text: string): string => fold(text).replace(/[\s']/g, "");

/** Similarity of two words, 0 when they are different words. */
function wordSim(u: string, l: string): number {
	if (u === l) return 1;
	const [s, g] = u.length <= l.length ? [u, l] : [l, u];
	if (s.length >= 4 && g.startsWith(s) && s.length / g.length >= 0.6) return 0.8;
	if (s.length >= 4) {
		const r = ratio(u, l);
		if (r >= 0.8) return r;
	}
	return 0;
}

function bigrams(s: string): Map<string, number> {
	const m = new Map<string, number>();
	if (s.length === 1) m.set(s, 1);
	for (let i = 0; i + 1 < s.length; i++) {
		const g = s.slice(i, i + 2);
		m.set(g, (m.get(g) ?? 0) + 1);
	}
	return m;
}

function dice(a: string, b: string): number {
	const x = bigrams(a);
	const y = bigrams(b);
	let inter = 0;
	let nx = 0;
	let ny = 0;
	for (const [g, n] of x) {
		nx += n;
		inter += Math.min(n, y.get(g) ?? 0);
	}
	for (const n of y.values()) ny += n;
	return nx + ny === 0 ? 0 : (2 * inter) / (nx + ny);
}

const CJK_NOISE = /[をはがのでねよ]|(?:してください|してくれ|します|して|する|ください|です)$/gu;

function cjkScore(a: string, b: string): number {
	const u = a.replace(CJK_NOISE, "");
	const l = b.replace(CJK_NOISE, "");
	if (!u || !l) return 0;
	if (u === l) return 1;
	if (u.length >= 2 && l.includes(u)) return 0.6 + 0.4 * (u.length / l.length);
	if (l.length >= 2 && u.includes(l)) return 0.7 + 0.3 * (l.length / u.length);
	return dice(u, l);
}

export interface LabelScore {
	index: number;
	score: number;
	/** Every utterance word matched a label word exactly (no fuzzy matches). */
	exact: boolean;
}

/**
 * Scores every label against the utterance words. `utterance` should already exclude words that are
 * pure intent vocabulary ("yes", "please", numbers) unless a label contains them.
 */
export function scoreLabels(utterance: string[], labels: string[]): LabelScore[] {
	const u = utterance.map((w) => w.replace(/'/g, "")).filter(Boolean);
	if (u.length === 0) return labels.map((_, index) => ({ index, score: 0, exact: false }));
	const uCompact = u.join("");
	const labelWords = labels.map(contentWords);
	const df = new Map<string, number>();
	for (const ws of labelWords) for (const w of new Set(ws)) df.set(w, (df.get(w) ?? 0) + 1);

	return labels.map((_, index) => {
		const lw = labelWords[index]!;
		const lCompact = lw.join("");
		if (hasCjk(uCompact) || hasCjk(lCompact)) {
			const s = cjkScore(uCompact, lCompact);
			return { index, score: s, exact: s === 1 };
		}
		let matchedU = 0;
		let exactWords = 0;
		let matchedL = 0;
		let totalL = 0;
		const usedL = new Set<number>();
		for (const w of lw) totalL += 1 / (df.get(w) ?? 1);
		for (const uw of u) {
			let best = 0;
			let bi = -1;
			lw.forEach((w, i) => {
				if (usedL.has(i)) return;
				const s = wordSim(uw, w);
				if (s > best) {
					best = s;
					bi = i;
				}
			});
			if (bi >= 0) {
				usedL.add(bi);
				matchedU += best;
				if (best === 1) exactWords++;
				matchedL += best / (df.get(lw[bi]!) ?? 1);
			}
		}
		const uttCov = matchedU / u.length;
		const labCov = totalL > 0 ? matchedL / totalL : 0;
		const tokenScore = uttCov * (0.55 + 0.45 * labCov);
		const wholeScore = uCompact.length >= 4 && lCompact.length >= 4 ? ratio(uCompact, lCompact) : 0;
		return { index, score: Math.max(tokenScore, wholeScore >= 0.8 ? wholeScore : 0), exact: exactWords === u.length };
	});
}

export type LabelMatch =
	| { kind: "match"; index: number; score: number }
	| { kind: "ambiguous"; candidates: number[] }
	| { kind: "none"; best: number };

/** Applies the acceptance threshold and the runner-up margin. */
export function matchLabel(utterance: string[], labels: string[]): LabelMatch {
	const ranked = scoreLabels(utterance, labels).sort((a, b) => b.score - a.score || a.index - b.index);
	const best = ranked[0];
	if (!best || best.score < ACCEPT_SCORE) return { kind: "none", best: best?.score ?? 0 };
	// A winner whose every word matched exactly beats runners-up that only matched fuzzily ("fast" vs "faster").
	const close = ranked.filter((r) => r.score >= PLAUSIBLE_SCORE && best.score - r.score < AMBIGUOUS_MARGIN && !(best.exact && !r.exact));
	if (close.length > 1) return { kind: "ambiguous", candidates: close.map((r) => r.index).sort((a, b) => a - b) };
	return { kind: "match", index: best.index, score: best.score };
}
