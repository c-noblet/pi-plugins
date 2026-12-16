/**
 * Answer session: the stateful wrapper around the pure parser that implements the controller's
 * `AnswerParser` and `PromptDescriber` strategies.
 *
 * Safety policy (all enforced here, never relaxed by confidence):
 *  - a destructive answer is parked as `pending`; the controller re-asks (`needs-confirm`) and only the
 *    explicit confirm phrase releases it; a bare "yes", a wrong phrase, silence or a timeout never does;
 *  - ambiguity and low match quality are re-asked with the options repeated;
 *  - the retry budget lives in the state machine (maxAnswerRetries); this module never guesses.
 */
import type { AnswerParser, AnswerVerdict, PromptDescriber, PromptDescriptor } from "../types.ts";
import { confirmPhrase, parseConfirm, type Pending } from "./confirm.ts";
import { describePrompt, type Note } from "./describe.ts";
import { parsePromptAnswer } from "./parse.ts";

export interface AnswerSessionOptions {
	/** Config `destructiveWords`: extra words on top of the built-in groups. */
	destructiveWords?: readonly string[];
	/** Config `confirmPhrase` (the English confirm word, default "confirm"). */
	confirmPhrase?: string;
	now?: () => number;
	/** How long a pending confirmation stays valid. Default 30 s; after that it is dropped (= denied). */
	confirmTimeoutMs?: number;
}

export interface AnswerSession {
	parseAnswer: AnswerParser;
	describePrompt: PromptDescriber;
	/** Forget all per-prompt state. */
	reset(): void;
}

export const DEFAULT_CONFIRM_TIMEOUT_MS = 30_000;

export function createAnswerSession(o: AnswerSessionOptions = {}): AnswerSession {
	const extra = o.destructiveWords ?? [];
	const now = o.now ?? (() => Date.now());
	const timeout = o.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
	let promptId: string | undefined;
	let pending: Pending | undefined;
	let note: Note | undefined;

	function forPrompt(p: PromptDescriptor): void {
		if (promptId !== p.id) {
			promptId = p.id;
			pending = undefined;
			note = undefined;
		}
	}

	const unclear = (n: Note): AnswerVerdict => {
		note = n;
		return { kind: "unclear" };
	};

	const parseAnswer: AnswerParser = (transcript, prompt) => {
		forPrompt(prompt);
		if (pending && now() > pending.expiresAt) {
			pending = undefined;
			return unclear({ kind: "confirm-expired" });
		}
		if (pending) {
			const r = parseConfirm(transcript.text, pending, extra, o.confirmPhrase);
			const p = pending;
			if (r === "confirmed") {
				pending = undefined;
				note = undefined;
				return { kind: "accept", answer: p.answer };
			}
			if (r === "cancel") {
				pending = undefined;
				note = undefined;
				return { kind: "accept", answer: { kind: "cancel" } };
			}
			if (r === "denied") {
				pending = undefined;
				if (p.answer.kind === "yes") return { kind: "accept", answer: { kind: "no" } };
				return unclear({ kind: "declined" });
			}
			return unclear({ kind: "confirm-wrong" });
		}

		const r = parsePromptAnswer(transcript.text, prompt, { destructiveWords: extra });
		switch (r.outcome) {
			case "cancel":
				note = undefined;
				return { kind: "accept", answer: { kind: "cancel" } };
			case "ambiguous":
				return unclear({ kind: "ambiguous", candidates: r.candidates });
			case "unrecognized":
				return unclear({ kind: "unrecognized" });
			case "parsed":
				note = undefined;
				if (!r.destructive) return { kind: "accept", answer: r.answer };
				pending = {
					answer: r.answer,
					groups: r.hits.map((h) => h.group),
					hits: r.hits,
					picked: r.answer.kind === "options" ? r.answer.indices.map((i) => prompt.options[i]?.label ?? "").join(", ") : "",
					expiresAt: now() + timeout,
				};
				return { kind: "needs-confirm" };
		}
	};

	const describe: PromptDescriber = (prompt, { language }) => {
		forPrompt(prompt);
		if (pending && now() > pending.expiresAt) {
			pending = undefined;
			note = { kind: "confirm-expired" };
		}
		const n = note;
		note = undefined; // each preamble is spoken once
		return describePrompt({
			prompt,
			language,
			note: n,
			confirm: pending ? { picked: pending.picked, phrase: confirmPhrase(pending.groups, language, o.confirmPhrase) } : undefined,
		});
	};

	return {
		parseAnswer,
		describePrompt: describe,
		reset: () => {
			promptId = undefined;
			pending = undefined;
			note = undefined;
		},
	};
}
