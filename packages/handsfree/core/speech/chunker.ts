/**
 * Pure chunk splitter: text -> sentence-aware chunks of at most `maxChars`
 * (300, or 120 for ja). The first chunk is the first sentence (low time-to-first-audio);
 * later sentences are merged greedily; a sentence longer than the limit is split at clause
 * punctuation, then at words (spaces) or hard at the limit (ja has no spaces).
 */
import type { Language, SpeakChunk } from "../types.ts";
import { maxChunkChars } from "./language.ts";

/** Silence appended after every chunk but the last (long-form pacing). */
export const CHUNK_SILENCE_MS = 300;

export function splitSentences(text: string, language: Language): string[] {
	const t = text.replace(/\s+/g, " ").trim();
	if (!t) return [];
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		const seg = new Intl.Segmenter(language, { granularity: "sentence" });
		return [...seg.segment(t)].map((s) => s.segment.trim()).filter(Boolean);
	}
	return t.match(/[^.!?。！？]+(?:[.!?。！？]+["')\]」』]*|$)\s*/g)?.map((s) => s.trim()).filter(Boolean) ?? [t];
}

function splitLong(sentence: string, max: number): string[] {
	if (sentence.length <= max) return [sentence];
	const out: string[] = [];
	// Clause pieces keep their trailing punctuation.
	const pieces = sentence.match(/[^,;:、，；：]+[,;:、，；：]?\s*/g) ?? [sentence];
	let cur = "";
	const push = (): void => {
		if (cur.trim()) out.push(cur.trim());
		cur = "";
	};
	for (const piece of pieces) {
		if (piece.length > max) {
			push();
			out.push(...splitWords(piece, max));
		} else if ((cur + piece).trim().length > max) {
			push();
			cur = piece;
		} else cur += piece;
	}
	push();
	return out;
}

function splitWords(s: string, max: number): string[] {
	const out: string[] = [];
	let rest = s.trim();
	while (rest.length > max) {
		let cut = rest.lastIndexOf(" ", max);
		if (cut <= 0) cut = max; // no space (ja, long token): hard cut at the limit
		out.push(rest.slice(0, cut).trim());
		rest = rest.slice(cut).trim();
	}
	if (rest) out.push(rest);
	return out;
}

export function splitText(text: string, language: Language): string[] {
	const max = maxChunkChars(language);
	const sentences = splitSentences(text, language).flatMap((s) => splitLong(s, max));
	const chunks: string[] = [];
	if (sentences.length === 0) return chunks;
	chunks.push(sentences[0]!);
	let cur = "";
	for (const s of sentences.slice(1)) {
		const joiner = language === "ja" ? "" : " ";
		if (cur && (cur + joiner + s).length > max) {
			chunks.push(cur);
			cur = s;
		} else cur = cur ? cur + joiner + s : s;
	}
	if (cur) chunks.push(cur);
	return chunks;
}

/** Chunks as speaker input, with the inter-chunk silence marker on all but the last. */
export function toSpeakChunks(texts: string[], language: Language, silenceMs = CHUNK_SILENCE_MS): SpeakChunk[] {
	return texts.map((text, i) => (i < texts.length - 1 && silenceMs > 0 ? { text, language, pauseAfterMs: silenceMs } : { text, language }));
}
