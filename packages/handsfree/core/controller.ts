/**
 * Controller: wires the pure reducer to the four ports, the echo gate and a clock.
 * All audio/UI side effects go through the ports and the `sink`; nothing here
 * touches hardware, models, pi or the network.
 */
import { isSupported } from "./speech/language.ts";
import { EchoGate } from "./echo-gate.ts";
import {
	initialState,
	reduce,
	type Effect,
	type LoopEvent,
	type LoopState,
	type Phase,
} from "./state-machine.ts";
import type {
	AnswerParser,
	Clock,
	Language,
	Listener,
	PromptDescriber,
	PromptDescriptor,
	PromptSurface,
	SpeakChunk,
	SpeakMode,
	SpeechPlanner,
	Speaker,
	Transcript,
	Trigger,
	Unsubscribe,
} from "./types.ts";

/** Where user-visible outcomes go (pi in production, a recorder in tests). */
export interface Sink {
	send(text: string): void;
	paste(text: string): void;
	notify(message: string, level: "info" | "warning" | "error"): void;
}

export interface ControllerOptions {
	listener: Listener;
	speaker: Speaker;
	trigger: Trigger;
	surface: PromptSurface;
	clock: Clock;
	sink: Sink;
	planSpeech?: SpeechPlanner;
	describePrompt?: PromptDescriber;
	parseAnswer?: AnswerParser;
	mode?: SpeakMode;
	autoSend?: boolean;
	maxAnswerRetries?: number;
	/** Decline the prompt (instead of leaving it for the keyboard) when answering fails or times out. */
	declineOnGiveUp?: boolean;
	/** Open the mic automatically once a prompt has been read aloud (default true). */
	askAutoListen?: boolean;
	echoTailMs?: number;
	defaultLanguage?: Language;
	/** Config language: "auto" or a code. A supported code forces the language of spoken prompts (replies are forced by the planner). Re-read per use. */
	languageSetting?: () => string;
	/** Per-phase watchdogs in ms (0 disables). */
	timeouts?: Partial<Record<Phase, number>>;
}

export const DEFAULT_TIMEOUTS: Partial<Record<Phase, number>> = {
	sent: 10_000,
	transcribing: 30_000,
	speaking: 180_000,
	asking: 60_000,
	answering: 60_000,
};

/** Placeholder planners; the summarizer/chunker and answer-parser tickets replace them. */
const defaultPlanSpeech: SpeechPlanner = (text, mode, language) =>
	mode === "off" || !text.trim() ? [] : [{ text: text.trim(), language }];

const defaultDescribePrompt: PromptDescriber = (prompt, { confirming, language }) => {
	const options = prompt.options.map((o, i) => `${i + 1}. ${o.label}`).join(". ");
	const text = confirming ? `Please confirm. ${prompt.text}` : `${prompt.text} ${options}`.trim();
	return [{ text, language }];
};

const defaultParseAnswer: AnswerParser = () => ({ kind: "unclear" });

const POLL_MS = 50;

export interface Controller {
	readonly state: LoopState;
	dispatch(event: LoopEvent): void;
	/** Notified after every state change (not for no-op events). */
	onState(handler: (state: LoopState, prev: LoopState) => void): Unsubscribe;
	enable(): void;
	disable(): void;
	configure(opts: { mode?: SpeakMode; autoSend?: boolean; maxAnswerRetries?: number; declineOnGiveUp?: boolean; askAutoListen?: boolean; echoTailMs?: number }): void;
	/** Language of the last transcript (or the default); used to pick the TTS language. */
	readonly language: Language;
	/** Press -> mic-open latency of PTT interrupts (a press while the speaker was active), measured on the injected clock. */
	interruptStats(): InterruptStats;
	dispose(): void;
}

export interface InterruptStats {
	count: number;
	lastMs: number | undefined;
	maxMs: number | undefined;
}

export function createController(o: ControllerOptions): Controller {
	const { listener, speaker, surface, clock, sink } = o;
	const planSpeech = o.planSpeech ?? defaultPlanSpeech;
	const describePrompt = o.describePrompt ?? defaultDescribePrompt;
	const parseAnswer = o.parseAnswer ?? defaultParseAnswer;
	const timeouts = { ...DEFAULT_TIMEOUTS, ...o.timeouts };
	const gate = new EchoGate({ now: clock.now, tailMs: o.echoTailMs ?? 400 });

	let state = initialState({ mode: o.mode, autoSend: o.autoSend, maxRetries: o.maxAnswerRetries, declineOnGiveUp: o.declineOnGiveUp, askAutoListen: o.askAutoListen });
	let language: Language = o.defaultLanguage ?? "en";
	const stateHandlers = new Set<(s: LoopState, prev: LoopState) => void>();

	// Speaker job bookkeeping.
	let jobSeq = 0;
	let currentJob: number | undefined;
	// Capture bookkeeping.
	let micOpen = false;
	let capture: { start: number; end?: number } | undefined;
	let cancelMicWait: (() => void) | undefined;
	// PTT interrupt latency: set by a press while the speaker is active, consumed when the mic opens.
	let interruptPressAt: number | undefined;
	const interrupts: InterruptStats = { count: 0, lastMs: undefined, maxMs: undefined };
	// Prompt bookkeeping.
	let prompt: PromptDescriptor | undefined;
	// Phase watchdog.
	let cancelWatchdog: (() => void) | undefined;
	// Event queue (effects may dispatch synchronously).
	const queue: LoopEvent[] = [];
	let draining = false;
	let disposed = false;
	// Invalidates async work (answer submission) started before a transition.
	let epoch = 0;

	function dispatch(event: LoopEvent): void {
		if (disposed) return;
		queue.push(event);
		if (draining) return;
		draining = true;
		try {
			for (let e = queue.shift(); e; e = queue.shift()) step(e);
		} finally {
			draining = false;
		}
	}

	function step(event: LoopEvent): void {
		const prev = state;
		const out = reduce(state, event);
		state = out.state;
		if (state.phase !== prev.phase) {
			epoch++;
			armWatchdog();
		}
		for (const fx of out.effects) run(fx);
		if (state !== prev) for (const h of [...stateHandlers]) h(state, prev);
		if (state.phase === "error" && prev.phase !== "error") queue.push({ type: "recovered" });
	}

	function armWatchdog(): void {
		cancelWatchdog?.();
		cancelWatchdog = undefined;
		const ms = timeouts[state.phase];
		if (!ms) return;
		const phase = state.phase;
		cancelWatchdog = clock.setTimeout(() => dispatch({ type: "timeout", phase }), ms);
	}

	// ------------------------------------------------------------ effects

	function run(fx: Effect): void {
		switch (fx.type) {
			case "start-listening":
				openMic();
				return;
			case "stop-listening":
				if (cancelMicWait) {
					interruptPressAt = undefined;
					// Pressed during the echo-tail blind window: nothing was captured.
					cancelMicWait();
					cancelMicWait = undefined;
					queue.push({ type: "transcript", transcript: { text: "", language, confidence: 0 } });
					return;
				}
				if (!micOpen) return; // capture already ended (VAD); the transcript is on its way
				if (capture) capture.end = clock.now();
				micOpen = false;
				attempt(() => listener.stop());
				return;
			case "cancel-listening":
				closeMic();
				return;
			case "send-message":
				sink.send(fx.text);
				return;
			case "paste-text":
				sink.paste(fx.text);
				return;
			case "speak-reply":
				speakChunks(planSpeech(fx.text, state.mode, language));
				return;
			case "speak-prompt":
				if (prompt) speakChunks(describePrompt(prompt, { confirming: state.confirming, language: o.languageSetting && isSupported(o.languageSetting()) ? o.languageSetting() : language }));
				return;
			case "cancel-speech":
				cancelSpeech();
				return;
			case "parse-answer":
				answer(fx.transcript);
				return;
			case "release-prompt":
				if (prompt) {
					const id = prompt.id;
					prompt = undefined;
					attempt(() => surface.release(id));
				}
				return;
			case "give-up":
				giveUp(fx.decline);
				return;
			case "notify-error":
				sink.notify(fx.message, "error");
				return;
		}
	}

	/** Voice handling failed or timed out: never accept; leave the prompt to the keyboard, or decline it when configured. */
	function giveUp(decline: boolean): void {
		const p = prompt;
		if (!p) return;
		prompt = undefined;
		const id = p.id;
		const keyboard = (): void => {
			attempt(() => surface.release(id));
			sink.notify("handsfree: could not get a clear answer; the prompt is left for the keyboard", "info");
		};
		if (!decline) return keyboard();
		surface.submit(id, p.kind === "permission" ? { kind: "no" } : { kind: "cancel" }).then(
			() => sink.notify("handsfree: could not get a clear answer; the prompt was declined", "info"),
			keyboard,
		);
	}

	function attempt(fn: () => void): void {
		try {
			fn();
		} catch (err) {
			queue.push({ type: "error", message: errorMessage(err) });
		}
	}

	function speakChunks(chunks: SpeakChunk[]): void {
		if (chunks.length === 0) {
			queue.push({ type: "speech-finished" });
			return;
		}
		const id = ++jobSeq;
		currentJob = id;
		gate.speakerStarted();
		attempt(() => speaker.speak({ id, chunks }));
	}

	function cancelSpeech(): void {
		if (currentJob !== undefined) {
			currentJob = undefined;
			attempt(() => speaker.cancel());
		}
		gate.speakerStopped();
	}

	function openMic(): void {
		cancelMicWait?.();
		cancelMicWait = undefined;
		const at = gate.micMayOpenAt();
		const now = clock.now();
		if (at !== null && at <= now) return beginCapture();
		// Blind window (echo tail) or speaker still winding down: retry later.
		const wait = at === null ? POLL_MS : at - now;
		cancelMicWait = clock.setTimeout(() => {
			cancelMicWait = undefined;
			openMic();
		}, wait);
	}

	function beginCapture(): void {
		capture = { start: clock.now() };
		if (interruptPressAt !== undefined) {
			const ms = capture.start - interruptPressAt;
			interruptPressAt = undefined;
			interrupts.count++;
			interrupts.lastMs = ms;
			interrupts.maxMs = Math.max(interrupts.maxMs ?? 0, ms);
		}
		micOpen = true;
		const myEpoch = epoch;
		try {
			const r = listener.start();
			if (r instanceof Promise) {
				r.catch((err) => {
					if (epoch === myEpoch) dispatch({ type: "error", message: errorMessage(err) });
				});
			}
		} catch (err) {
			micOpen = false;
			queue.push({ type: "error", message: errorMessage(err) });
		}
	}

	function closeMic(): void {
		interruptPressAt = undefined;
		cancelMicWait?.();
		cancelMicWait = undefined;
		capture = undefined;
		if (micOpen) {
			micOpen = false;
			attempt(() => listener.cancel());
		}
	}

	function answer(transcript: Transcript): void {
		const p = prompt;
		if (!p) {
			queue.push({ type: "answer-unclear" });
			return;
		}
		const verdict = parseAnswer(transcript, p, { confirming: state.confirming });
		if (verdict.kind === "unclear") return void queue.push({ type: "answer-unclear" });
		if (verdict.kind === "needs-confirm") return void queue.push({ type: "answer-needs-confirm" });
		const myEpoch = epoch;
		surface.submit(p.id, verdict.answer).then(
			() => {
				if (epoch !== myEpoch) return;
				prompt = undefined;
				dispatch({ type: "answer-ok" });
			},
			(err) => {
				if (epoch === myEpoch) dispatch({ type: "error", message: `Could not answer the prompt: ${errorMessage(err)}` });
			},
		);
	}

	// ------------------------------------------------------------ port subscriptions

	const unsubs: Unsubscribe[] = [];

	unsubs.push(
		o.trigger.subscribe((e) => {
			if (e.type === "press" && gate.speakerActive) interruptPressAt = clock.now();
			dispatch({ type: e.type });
		}),
	);

	unsubs.push(
		listener.subscribe((e) => {
			switch (e.type) {
				case "utterance-end":
					if (capture) capture.end ??= clock.now();
					micOpen = false;
					dispatch({ type: "utterance-end" });
					return;
				case "transcript": {
					const c = capture;
					capture = undefined;
					if (c && e.transcript.text.trim() && gate.captureTainted(c.start, c.end ?? clock.now())) {
						micOpen = false;
						dispatch({ type: "transcript-discarded" });
						return;
					}
					if (e.transcript.text.trim()) language = e.transcript.language;
					micOpen = false;
					dispatch({ type: "transcript", transcript: e.transcript });
					return;
				}
				case "error":
					micOpen = false;
					dispatch({ type: "error", message: e.message });
					return;
				case "level":
					return;
			}
		}),
	);

	unsubs.push(
		speaker.subscribe((e) => {
			if (e.jobId !== currentJob) return; // stale event from a cancelled job
			switch (e.type) {
				case "finished":
					currentJob = undefined;
					gate.speakerStopped();
					dispatch({ type: "speech-finished" });
					return;
				case "error":
					currentJob = undefined;
					gate.speakerStopped();
					dispatch({ type: "error", message: e.message });
					return;
				default:
					return;
			}
		}),
	);

	unsubs.push(
		surface.subscribe((e) => {
			if (e.type === "open") {
				const accepts = ["idle", "sent", "thinking", "speaking"].includes(state.phase);
				if (!accepts) return; // keyboard handles it
				prompt = e.prompt;
				dispatch({ type: "prompt-open" });
			} else if (prompt?.id === e.id) {
				prompt = undefined;
				dispatch({ type: "prompt-closed" });
			}
		}),
	);

	// ------------------------------------------------------------ public surface

	return {
		get state() {
			return state;
		},
		get language() {
			return language;
		},
		dispatch,
		interruptStats: () => ({ ...interrupts }),
		onState(h) {
			stateHandlers.add(h);
			return () => stateHandlers.delete(h);
		},
		enable: () => dispatch({ type: "enable" }),
		disable: () => dispatch({ type: "disable" }),
		configure(opts) {
			if (opts.echoTailMs !== undefined) gate.setTailMs(opts.echoTailMs);
			dispatch({ type: "configure", mode: opts.mode, autoSend: opts.autoSend, maxRetries: opts.maxAnswerRetries, declineOnGiveUp: opts.declineOnGiveUp, askAutoListen: opts.askAutoListen });
		},
		dispose() {
			if (disposed) return;
			dispatch({ type: "disable" });
			disposed = true;
			cancelWatchdog?.();
			cancelMicWait?.();
			for (const u of unsubs) u();
		},
	};
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
