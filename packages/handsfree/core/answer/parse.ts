/**
 * Pure answer parser: (utterance, prompt) -> parsed | ambiguous | unrecognized | cancel.
 *
 * It never looks at Transcript.confidence (a fixed placeholder: sherpa Whisper gives no probabilities).
 * "Confidence" here is the structural certainty of the match: keyword = 1, fuzzy label = its score.
 * When in doubt it refuses (ambiguous / unrecognized); the session re-asks, and never guesses.
 */
import type { PromptAnswer, PromptDescriptor } from "../types.ts";
import { classifyDestructive, type DestructiveHit } from "./destructive.ts";
import { tokenise, type Tok } from "./lexicon.ts";
import { compact, contentWords, matchLabel } from "./match.ts";

const contentWordsOf = (words: string[]): string[] => contentWords(words.join(" "));

export interface ParseOptions {
	/** Extra destructive words (config `destructiveWords`). */
	destructiveWords?: readonly string[];
}

export type ParseResult =
	| {
			outcome: "parsed";
			answer: PromptAnswer;
			/** True when the answer needs an explicit spoken confirm phrase. */
			destructive: boolean;
			hits: DestructiveHit[];
			via: "keyword" | "number" | "label" | "freetext";
			confidence: number;
	  }
	| { outcome: "ambiguous"; reason: string; candidates: number[] }
	| { outcome: "unrecognized"; reason: string }
	| { outcome: "cancel" };

const unrecognized = (reason: string): ParseResult => ({ outcome: "unrecognized", reason });
const ambiguous = (reason: string, candidates: number[] = []): ParseResult => ({ outcome: "ambiguous", reason, candidates });

const FREE_TEXT =
	/^\s*(?:something else|something different|something other|none of these|none of the above|autre chose|quelque chose d'autre|etwas anderes|etwas andere|その他|それ以外)\s*[:：,，、.\-–—]?\s*([\s\S]*)$/i;

const NUMBER_PREFIX = new Set(["number", "nummer", "numero", "option", "choice"]);

// ------------------------------------------------------------------ token normalisation

/** Resolves weak numbers ("one" the article, "to"/"for" mishearings) and drops "one" in "the second one". */
function normalise(toks: Tok[]): Tok[] {
	const content = toks.filter((t) => t.kind !== "filler");
	const out: Tok[] = [];
	toks.forEach((t, i) => {
		const prev = toks[i - 1];
		if (t.kind === "num" && t.weak) {
			if (prev && (prev.kind === "ord" || prev.kind === "last") && t.weak === "article") return; // "the second one"
			const sole = content.length === 1;
			const prefixed = prev !== undefined && NUMBER_PREFIX.has(prev.text);
			const inList = t.weak === "article" && content.every((c) => c.kind === "num" || c.kind === "and" || c.kind === "yes" || c.kind === "ord" || c.kind === "last");
			if (!(sole || prefixed || inList)) {
				out.push({ kind: "filler", text: t.text }); // "the rust one": carries no meaning of its own
				return;
			}
		}
		out.push(t);
	});
	return out;
}

interface Selection {
	present: boolean;
	indices: number[];
	outOfRange: boolean;
}

function selection(toks: Tok[], n: number): Selection {
	const sel: Selection = { present: false, indices: [], outOfRange: false };
	const take = (v: number | undefined): void => {
		sel.present = true;
		if (v === undefined || v < 1 || v > n) sel.outOfRange = true;
		else if (!sel.indices.includes(v - 1)) sel.indices.push(v - 1);
	};
	for (const t of toks) {
		if (t.kind === "num" || t.kind === "ord") take(t.value);
		else if (t.kind === "last") take(n);
		else if (t.kind === "all") {
			sel.present = true;
			for (let i = 0; i < n; i++) if (!sel.indices.includes(i)) sel.indices.push(i);
			if (n === 0) sel.outOfRange = true;
		}
	}
	sel.indices.sort((a, b) => a - b);
	return sel;
}

// ------------------------------------------------------------------ polarity of option labels

/** "yes" / "no" when the label starts with an affirmative / negative word ("Allow once", "No, keep it", "Don't allow"). */
export function labelPolarity(label: string): "yes" | "no" | undefined {
	const first = tokenise(label).find((t) => t.kind !== "filler");
	if (!first) return undefined;
	if (first.kind === "yes") return "yes";
	if (first.kind === "no" || first.kind === "neg" || first.kind === "cancel") return "no";
	return undefined;
}

// ------------------------------------------------------------------ destructiveness

function promptHits(prompt: PromptDescriptor, extra: readonly string[]): DestructiveHit[] {
	return classifyDestructive(prompt.text, extra);
}

function evaluateOptions(indices: number[], prompt: PromptDescriptor, extra: readonly string[]): { destructive: boolean; hits: DestructiveHit[] } {
	const pHits = promptHits(prompt, extra);
	const promptDestructive = prompt.destructive === true || pHits.length > 0;
	let destructive = false;
	const hits: DestructiveHit[] = [];
	for (const i of indices) {
		const o = prompt.options[i]!;
		const lHits = classifyDestructive(o.label, extra);
		const negative = labelPolarity(o.label) === "no";
		if (o.destructive || lHits.length > 0 || (promptDestructive && !negative)) {
			destructive = true;
			hits.push(...(lHits.length > 0 ? lHits : pHits));
		}
	}
	return { destructive, hits: dedupe(hits) };
}

function dedupe(hits: DestructiveHit[]): DestructiveHit[] {
	const seen = new Set<string>();
	return hits.filter((h) => (seen.has(h.group) ? false : (seen.add(h.group), true)));
}

function options(indices: number[], prompt: PromptDescriptor, extra: readonly string[], via: "number" | "label" | "keyword", confidence: number): ParseResult {
	const { destructive, hits } = evaluateOptions(indices, prompt, extra);
	return { outcome: "parsed", answer: { kind: "options", indices }, destructive, hits, via, confidence };
}

function yesNo(polarity: "yes" | "no", prompt: PromptDescriptor, extra: readonly string[]): ParseResult {
	const cands: number[] = [];
	prompt.options.forEach((o, i) => {
		if (labelPolarity(o.label) === polarity) cands.push(i);
	});
	if (cands.length === 1) return options(cands, prompt, extra, "keyword", 1);
	if (cands.length > 1) return ambiguous("several options match yes/no", cands);
	if (prompt.options.length === 0 || prompt.kind === "permission") {
		const pHits = promptHits(prompt, extra);
		const destructive = polarity === "yes" && (prompt.destructive === true || pHits.length > 0);
		return { outcome: "parsed", answer: { kind: polarity }, destructive, hits: destructive ? pHits : [], via: "keyword", confidence: 1 };
	}
	return unrecognized("yes/no is not one of the options");
}

// ------------------------------------------------------------------ label / segment resolution

type Segment = { kind: "indices"; indices: number[]; via: "number" | "label"; score: number } | { kind: "ambiguous"; candidates: number[] } | { kind: "none"; reason: string } | { kind: "skip" };

function resolveSegment(text: string, prompt: PromptDescriptor, labelWords: Set<string>, negated: { value: boolean }): Segment {
	const toks = normalise(tokenise(text));
	const sel = selection(toks, prompt.options.length);
	const unk = toks.filter((t) => t.kind === "unk");
	if (sel.present && unk.length === 0) {
		if (sel.outOfRange) return { kind: "none", reason: "number out of range" };
		return { kind: "indices", indices: sel.indices, via: "number", score: 1 };
	}
	// Words that may be part of a label: unknown words, and vocabulary words that occur in some label.
	const words = toks.filter((t) => t.kind === "unk" || labelWords.has(t.text)).map((t) => t.text);
	if (words.length === 0) return { kind: "skip" };
	const uttWords = contentWordsOf(words);
	const m = matchLabel(uttWords, prompt.options.map((o) => o.label));
	if (m.kind === "ambiguous") return { kind: "ambiguous", candidates: m.candidates };
	if (m.kind === "none") return { kind: "none", reason: "no option matches" };
	// A negator is fine only when it is the label's own ("No, keep it", "Don't allow").
	if (negated.value && labelPolarity(prompt.options[m.index]!.label) !== "no") return { kind: "ambiguous", candidates: [m.index] };
	return { kind: "indices", indices: [m.index], via: "label", score: m.score };
}

const SEPARATORS = /\s*(?:,|;|&|、|\band\b|\bet\b|\bund\b|と)\s*/i;

// ------------------------------------------------------------------ input prompts (ctx.ui.input)

/** The whole utterance is the typed text; only a lone "cancel" / "repeat" is a command. */
function parseInput(raw: string): ParseResult {
	const toks = tokenise(raw).filter((t) => t.kind !== "filler");
	if (toks.length === 1 && toks[0]!.kind === "cancel") return { outcome: "cancel" };
	if (toks.length === 1 && toks[0]!.kind === "repeat") return unrecognized("repeat requested");
	return { outcome: "parsed", answer: { kind: "freetext", text: raw }, destructive: false, hits: [], via: "freetext", confidence: 1 };
}

// ------------------------------------------------------------------ entry point

export function parsePromptAnswer(utterance: string, prompt: PromptDescriptor, opts: ParseOptions = {}): ParseResult {
	const extra = opts.destructiveWords ?? [];
	const raw = utterance.trim();
	if (!/[\p{L}\p{N}]/u.test(raw)) return unrecognized("empty");
	const n = prompt.options.length;

	// 1. free text ("something else: use Rust")
	if (prompt.kind === "input") return parseInput(raw);
	if (prompt.kind === "question" && prompt.freeText !== false) {
		const m = FREE_TEXT.exec(raw.normalize("NFKC").replace(/[’‘]/g, "'"));
		if (m) {
			const rest = (m[1] ?? "").trim();
			if (/[\p{L}\p{N}]/u.test(rest)) {
				return { outcome: "parsed", answer: { kind: "freetext", text: rest }, destructive: false, hits: [], via: "freetext", confidence: 1 };
			}
			return unrecognized("free text without content");
		}
	}

	// 2. the whole utterance is exactly one option label
	const c = compact(raw);
	const exact = prompt.options.map((o, i) => (compact(o.label) === c ? i : -1)).filter((i) => i >= 0);
	if (exact.length === 1) return options(exact, prompt, extra, "label", 1);
	if (exact.length > 1) return ambiguous("identical option labels", exact);

	// 3. vocabulary
	const toks = normalise(tokenise(raw));
	const has = (k: Tok["kind"]): boolean => toks.some((t) => t.kind === k);
	if (has("repeat")) return unrecognized("repeat requested");
	if (has("hedge") || has("or")) return ambiguous("hedged or alternative answer");
	const yes = has("yes");
	const no = has("no");
	const neg = has("neg");
	const cancel = has("cancel");
	if (yes && (no || neg || cancel)) return ambiguous("contradictory answer");
	if (neg && cancel) return ambiguous("negated cancel");
	const sel = selection(toks, n);
	if (cancel) return sel.present ? ambiguous("cancel with a selection") : { outcome: "cancel" };

	const unk = toks.filter((t) => t.kind === "unk");
	const negated = no || neg;

	if (sel.present && unk.length === 0) {
		if (negated) return ambiguous("negated selection");
		if (sel.outOfRange) return unrecognized("number out of range");
		if (sel.indices.length > 1 && !prompt.multiSelect) return ambiguous("several numbers for a single choice", sel.indices);
		return options(sel.indices, prompt, extra, "number", 1);
	}
	if (!sel.present && unk.length === 0) {
		if (negated) return yesNo("no", prompt, extra);
		if (yes) return yesNo("yes", prompt, extra);
		return unrecognized("nothing to act on");
	}

	// 4. labels (possibly several, separated by "and")
	if (n === 0) return unrecognized("no options to match");
	const labelWords = new Set(prompt.options.flatMap((o) => contentWordsOf([o.label])));
	const flag = { value: negated };
	const segs = raw.split(SEPARATORS).filter((s) => s.trim() !== "");
	const resolved = segs.map((s) => resolveSegment(s, prompt, labelWords, flag)).filter((s) => s.kind !== "skip");
	if (resolved.length === 0) return unrecognized("nothing to match");
	if (resolved.some((s) => s.kind === "none")) {
		const r = resolved.find((s) => s.kind === "none");
		return unrecognized(r?.kind === "none" ? r.reason : "no option matches");
	}
	const amb = resolved.find((s) => s.kind === "ambiguous");
	if (amb?.kind === "ambiguous") return ambiguous("close matches", amb.candidates);
	const indices = [...new Set(resolved.flatMap((s) => (s.kind === "indices" ? s.indices : [])))].sort((a, b) => a - b);
	if (indices.length > 1 && !prompt.multiSelect) return ambiguous("several options for a single choice", indices);
	const score = Math.min(...resolved.map((s) => (s.kind === "indices" ? s.score : 1)));
	const via = resolved.every((s) => s.kind === "indices" && s.via === "number") ? "number" : "label";
	return options(indices, prompt, extra, via, score);
}
