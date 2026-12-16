import type { LoopState, Phase } from "./core/state-machine.ts";

export const STATUS_KEY = "handsfree";
/** Footer slot of a running `/say` long read (separate from the voice-loop badge). */
export const DOWNLOAD_STATUS_KEY = "handsfree-download";
export const SAY_STATUS_KEY = "handsfree-say";

const LABEL: Record<Exclude<Phase, "disabled">, string> = {
	idle: "idle",
	listening: "listening",
	transcribing: "transcribing",
	sent: "sent",
	thinking: "thinking",
	speaking: "speaking",
	asking: "asking",
	answering: "answering",
	error: "error",
};

/** Footer badge text for a state; `undefined` clears the badge (disabled). */
export function badge(state: LoopState): string | undefined {
	if (state.phase === "disabled") return undefined;
	return `🎙 ${LABEL[state.phase]}`;
}

/** Writes the badge through a `setStatus`-shaped function; only calls it when the text changed. */
export function createBadgeUpdater(setStatus: (key: string, text: string | undefined) => void): (state: LoopState) => void {
	let last: string | undefined | null = null;
	return (state) => {
		const text = badge(state);
		if (text === last) return;
		last = text;
		setStatus(STATUS_KEY, text);
	};
}
