/**
 * Speech planner: assistant reply + mode -> chunks for the Speaker.
 * Pure; the controller calls it with the last user language as the fallback.
 */
import type { Language, SpeakChunk, SpeechPlanner } from "../types.ts";
import { CHUNK_SILENCE_MS, splitText, toSpeakChunks } from "./chunker.ts";
import { cleanReply } from "./clean.ts";
import { isSupported, segmentByLanguage, type LanguageSegment } from "./language.ts";
import { resolveLanguage } from "./router.ts";
import { preferSpokenLine, ruleBasedSummarizer, type Summarizer } from "./summarizer.ts";

export interface PlannerOptions {
	summarizer?: Summarizer;
	/** Takes (and clears) the model-written spoken line for the reply being planned. */
	takeSpokenLine?: () => string | undefined;
	/** Config language: "auto" or a fixed code. Re-read per call so `/handsfree lang` takes effect. */
	languageSetting?: () => string;
	defaultLanguage?: Language;
}

export function createSpeechPlanner(opts: PlannerOptions = {}): SpeechPlanner {
	const summarizer = opts.summarizer ?? preferSpokenLine(ruleBasedSummarizer());
	return (replyText, mode, userLanguage): SpeakChunk[] => {
		const spokenLine = opts.takeSpokenLine?.(); // always consume, even in mode off
		if (mode === "off") return [];
		const cleaned = cleanReply(replyText);
		const setting = opts.languageSetting?.() ?? "auto";
		const languageOf = (sample: string): Language => resolveLanguage(sample, setting, userLanguage, opts.defaultLanguage);
		/** Per-language segments of `text`; a forced language never splits. `primary` is the fallback for undecidable text. */
		const chunksOf = (text: string, primary: Language): SpeakChunk[] => {
			const segments: LanguageSegment[] = isSupported(setting) ? [{ text, language: setting }] : segmentByLanguage(text, primary, userLanguage, opts.defaultLanguage);
			const chunks = segments.flatMap((seg) => toSpeakChunks(splitText(seg.text, seg.language), seg.language));
			// Re-apply the pause marker across segment boundaries: all chunks but the last.
			return chunks.map((c, i) => {
				const { pauseAfterMs: _drop, ...rest } = c;
				return i < chunks.length - 1 ? { ...rest, pauseAfterMs: c.pauseAfterMs ?? CHUNK_SILENCE_MS } : rest;
			});
		};
		if (mode === "full") {
			if (!cleaned.prose) return [];
			return chunksOf(cleaned.prose, languageOf(cleaned.prose));
		}
		const sample = spokenLine ?? cleaned.prose;
		if (!sample) return [];
		const language = languageOf(sample);
		const text = summarizer({ ...cleaned, language, spokenLine });
		return chunksOf(text, language);
	};
}
