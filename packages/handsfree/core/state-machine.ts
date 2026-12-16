/**
 * Pure reducer for the hands-free loop: (state, event) -> (state, effects).
 * No I/O, no timers, no clock. The controller executes effects through the ports.
 */
import type { SpeakMode, Transcript } from "./types.ts";

export type Phase =
	| "disabled"
	| "idle"
	| "listening"
	| "transcribing"
	| "sent"
	| "thinking"
	| "speaking"
	| "asking"
	| "answering"
	| "error";

export interface LoopState {
	phase: Phase;
	mode: SpeakMode;
	autoSend: boolean;
	maxRetries: number;
	/** When the retry budget is spent (or answering times out): decline the prompt safely instead of leaving it for the keyboard. */
	declineOnGiveUp: boolean;
	/** Open the mic once the prompt has been read aloud (config `askAutoListen`); false = wait for the PTT key. */
	askAutoListen: boolean;
	/** The prompt has been read and the loop waits for the PTT key (askAutoListen=false). */
	awaitingKey: boolean;
	/** Unclear answers so far for the open prompt. */
	retries: number;
	/** The open prompt needs an explicit confirm phrase (destructive / ambiguous answer). */
	confirming: boolean;
	/** Last error message (phase "error" only). */
	error?: string;
}

export type LoopEvent =
	| { type: "enable" }
	| { type: "disable" }
	| { type: "configure"; mode?: SpeakMode; autoSend?: boolean; maxRetries?: number; declineOnGiveUp?: boolean; askAutoListen?: boolean }
	| { type: "press" }
	| { type: "cancel" }
	| { type: "utterance-end" }
	| { type: "transcript"; transcript: Transcript }
	/** The echo gate discarded a transcript that overlapped playback or its tail. */
	| { type: "transcript-discarded" }
	| { type: "agent-start" }
	| { type: "agent-end"; reply?: string }
	| { type: "speech-finished" }
	| { type: "prompt-open" }
	| { type: "prompt-closed" }
	| { type: "answer-ok" }
	| { type: "answer-unclear" }
	| { type: "answer-needs-confirm" }
	| { type: "timeout"; phase: Phase }
	| { type: "error"; message: string }
	| { type: "recovered" };

export type Effect =
	| { type: "start-listening" }
	| { type: "stop-listening" }
	| { type: "cancel-listening" }
	| { type: "send-message"; text: string }
	| { type: "paste-text"; text: string }
	| { type: "speak-reply"; text: string }
	| { type: "speak-prompt" }
	| { type: "cancel-speech" }
	| { type: "parse-answer"; transcript: Transcript }
	| { type: "release-prompt" }
	/** Stop voice handling after failed answers: leave the prompt for the keyboard, or decline it safely. Never accepts. */
	| { type: "give-up"; decline: boolean }
	| { type: "notify-error"; message: string };

export interface Transition {
	state: LoopState;
	effects: Effect[];
}

export const DEFAULT_MAX_RETRIES = 2;

export function initialState(over: Partial<Pick<LoopState, "mode" | "autoSend" | "maxRetries" | "declineOnGiveUp" | "askAutoListen">> = {}): LoopState {
	return {
		phase: "disabled",
		mode: over.mode ?? "summary",
		autoSend: over.autoSend ?? true,
		maxRetries: over.maxRetries ?? DEFAULT_MAX_RETRIES,
		declineOnGiveUp: over.declineOnGiveUp ?? false,
		askAutoListen: over.askAutoListen ?? true,
		awaitingKey: false,
		retries: 0,
		confirming: false,
	};
}

const go = (s: LoopState, phase: Phase, effects: Effect[] = [], patch: Partial<LoopState> = {}): Transition => ({
	state: { ...s, awaitingKey: false, ...patch, phase },
	effects,
});
const stay = (s: LoopState, effects: Effect[] = []): Transition => ({ state: s, effects });

/** Back to idle with a clean prompt-handling slate. */
const toIdle = (s: LoopState, effects: Effect[] = []): Transition =>
	go(s, "idle", effects, { retries: 0, confirming: false, error: undefined });

/** The agent finished: speak the reply (or not). */
function afterAgentEnd(s: LoopState, reply: string | undefined): Transition {
	const text = reply?.trim();
	if (s.mode === "off" || !text) return toIdle(s);
	return go(s, "speaking", [{ type: "speak-reply", text }]);
}

function onTranscript(s: LoopState, t: Transcript): Transition {
	if (!t.text.trim()) return toIdle(s); // empty / hallucination filtered
	if (s.autoSend) return go(s, "sent", [{ type: "send-message", text: t.text }]);
	return toIdle(s, [{ type: "paste-text", text: t.text }]);
}

function onPress(s: LoopState): Transition {
	switch (s.phase) {
		case "idle":
			return go(s, "listening", [{ type: "start-listening" }]);
		case "listening":
			return go(s, "transcribing", [{ type: "stop-listening" }]);
		case "sent":
		case "thinking":
			return go(s, "listening", [{ type: "start-listening" }]);
		case "speaking":
			// Cancel playback first; the controller opens the mic after the echo tail.
			return go(s, "listening", [{ type: "cancel-speech" }, { type: "start-listening" }]);
		case "asking":
			// Skip the rest of the read-aloud and answer now.
			return go(s, "answering", [{ type: "cancel-speech" }, { type: "start-listening" }]);
		case "answering":
			return stay(s, [{ type: "stop-listening" }]);
		default:
			return stay(s); // disabled, transcribing, error
	}
}

function onCancel(s: LoopState): Transition {
	switch (s.phase) {
		case "listening":
		case "transcribing":
			return toIdle(s, [{ type: "cancel-listening" }]);
		case "speaking":
			return toIdle(s, [{ type: "cancel-speech" }]);
		case "asking":
			return toIdle(s, [{ type: "cancel-speech" }, { type: "release-prompt" }]);
		case "answering":
			return toIdle(s, [{ type: "cancel-listening" }, { type: "release-prompt" }]); // user cancelled: the keyboard decides
		default:
			return stay(s);
	}
}

function onPromptOpen(s: LoopState): Transition {
	switch (s.phase) {
		case "idle":
		case "sent":
		case "thinking":
			return go(s, "asking", [{ type: "speak-prompt" }], { retries: 0, confirming: false });
		case "speaking":
			return go(s, "asking", [{ type: "cancel-speech" }, { type: "speak-prompt" }], { retries: 0, confirming: false });
		default:
			return stay(s); // mic busy / already asking / disabled: the keyboard handles it
	}
}

function onTimeout(s: LoopState, phase: Phase): Transition {
	if (phase !== s.phase) return stay(s); // stale timer
	switch (s.phase) {
		case "sent":
			return toIdle(s); // pi never started a run (e.g. slash command): stop waiting
		case "transcribing":
			return onError(s, "Transcription timed out");
		case "speaking":
			return onError(s, "Speech playback timed out");
		case "asking":
			// Read aloud, mic closed, nobody pressed the key: leave the prompt to the keyboard (not an error).
			if (s.awaitingKey) return toIdle(s, [{ type: "cancel-speech" }, { type: "give-up", decline: s.declineOnGiveUp }]);
			return onError(s, "Reading the prompt timed out");
		case "answering":
			// Timeouts deny: nothing is accepted, the prompt is declined or left for the keyboard.
			return toIdle(s, [{ type: "cancel-listening" }, { type: "give-up", decline: s.declineOnGiveUp }]);
		default:
			return stay(s);
	}
}

function onError(s: LoopState, message: string): Transition {
	if (s.phase === "disabled" || s.phase === "error") return stay(s);
	const effects: Effect[] = [{ type: "cancel-listening" }, { type: "cancel-speech" }];
	if (s.phase === "asking" || s.phase === "answering") effects.push({ type: "release-prompt" });
	effects.push({ type: "notify-error", message });
	return go(s, "error", effects, { error: message, retries: 0, confirming: false });
}

export function reduce(s: LoopState, e: LoopEvent): Transition {
	// Events valid in every phase.
	switch (e.type) {
		case "configure":
			return stay({
				...s,
				mode: e.mode ?? s.mode,
				autoSend: e.autoSend ?? s.autoSend,
				maxRetries: e.maxRetries ?? s.maxRetries,
				declineOnGiveUp: e.declineOnGiveUp ?? s.declineOnGiveUp,
				askAutoListen: e.askAutoListen ?? s.askAutoListen,
			});
		case "enable":
			return s.phase === "disabled" ? toIdle(s) : stay(s);
		case "disable":
			if (s.phase === "disabled") return stay(s);
			return go(s, "disabled", [{ type: "cancel-listening" }, { type: "cancel-speech" }, { type: "release-prompt" }], {
				retries: 0,
				confirming: false,
				error: undefined,
			});
	}
	if (s.phase === "disabled") return stay(s);

	switch (e.type) {
		case "error":
			return onError(s, e.message);
		case "recovered":
			return s.phase === "error" ? toIdle(s) : stay(s);
		case "timeout":
			return onTimeout(s, e.phase);
		case "press":
			return onPress(s);
		case "cancel":
			return onCancel(s);
		case "prompt-open":
			return onPromptOpen(s);
	}
	if (s.phase === "error") return stay(s);

	switch (e.type) {
		case "utterance-end":
			return s.phase === "listening" ? go(s, "transcribing") : stay(s);

		case "transcript":
			if (s.phase === "listening" || s.phase === "transcribing") return onTranscript(s, e.transcript);
			if (s.phase === "answering") {
				if (!e.transcript.text.trim()) return reduce(s, { type: "answer-unclear" });
				return stay(s, [{ type: "parse-answer", transcript: e.transcript }]);
			}
			return stay(s); // late transcript after cancel: drop

		case "transcript-discarded":
			if (s.phase === "listening" || s.phase === "transcribing") return toIdle(s);
			if (s.phase === "answering") return stay(s, [{ type: "start-listening" }]);
			return stay(s);

		case "agent-start":
			if (s.phase === "idle" || s.phase === "sent") return go(s, "thinking");
			if (s.phase === "speaking") return go(s, "thinking", [{ type: "cancel-speech" }]);
			return stay(s);

		case "agent-end":
			if (s.phase === "thinking" || s.phase === "sent" || s.phase === "idle") return afterAgentEnd(s, e.reply);
			return stay(s); // user is talking / a prompt is open: don't speak over it

		case "speech-finished":
			if (s.phase === "speaking") return toIdle(s);
			if (s.phase === "asking") {
				if (s.askAutoListen) return go(s, "answering", [{ type: "start-listening" }]);
				return go(s, "asking", [], { awaitingKey: true }); // wait for the PTT key
			}
			return stay(s);

		case "answer-ok":
			if (s.phase === "asking" || s.phase === "answering") return go(s, "thinking", [], { retries: 0, confirming: false });
			return stay(s);

		case "answer-needs-confirm":
			if (s.phase === "answering") return go(s, "asking", [{ type: "speak-prompt" }], { confirming: true });
			return stay(s);

		case "answer-unclear":
			if (s.phase !== "answering") return stay(s);
			if (s.retries + 1 >= s.maxRetries) {
				// Budget spent: never guess; leave the prompt to the keyboard (or decline it when configured).
				return toIdle(s, [{ type: "cancel-listening" }, { type: "give-up", decline: s.declineOnGiveUp }]);
			}
			return go(s, "asking", [{ type: "speak-prompt" }], { retries: s.retries + 1 });

		case "prompt-closed":
			// Answered on the keyboard (or dismissed).
			if (s.phase === "asking") return go(s, "thinking", [{ type: "cancel-speech" }], { retries: 0, confirming: false });
			if (s.phase === "answering") return go(s, "thinking", [{ type: "cancel-listening" }], { retries: 0, confirming: false });
			return stay(s);

		default:
			return stay(s);
	}
}
