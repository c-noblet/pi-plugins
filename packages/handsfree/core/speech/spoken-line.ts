/**
 * Model-written spoken summary. The model is asked to end each reply with a one-line
 * `<spoken>…</spoken>` block; we extract it for TTS and strip it from the on-screen text.
 * When the block is missing the rule-based summarizer is the fallback.
 */
import { cleanReply } from "./clean.ts";

export const SPOKEN_TAG_OPEN = "<spoken>";
export const SPOKEN_TAG_CLOSE = "</spoken>";
/** Longest spoken line we accept; longer is cut at a word boundary by the planner's chunker anyway. */
export const MAX_SPOKEN_LINE = 300;

/** Appended to the system prompt; kept short to cost few tokens. */
export const SPOKEN_INSTRUCTION =
	"Voice mode is on: end every reply with one line <spoken>one or two short plain sentences summarizing the reply for text-to-speech, " +
	"in the reply's language, no code, paths, URLs or markdown</spoken>.";

const BLOCK = /<spoken>([\s\S]*?)<\/spoken>/gi;

export interface SpokenSplit {
	/** The reply without any `<spoken>` block (trailing whitespace trimmed). */
	text: string;
	/** Sanitized one-line summary of the last block; undefined when absent or empty after cleaning. */
	line: string | undefined;
}

export function extractSpokenLine(reply: string): SpokenSplit {
	let last: string | undefined;
	for (const m of reply.matchAll(BLOCK)) last = m[1];
	if (last === undefined) return { text: reply, line: undefined };
	const text = reply.replace(BLOCK, "").replace(/\s+$/, "");
	const cleaned = cleanReply(last).prose.replace(/\s+/g, " ").trim();
	return { text, line: cleaned || undefined };
}
