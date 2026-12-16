/**
 * Ports and shared types for the handsfree core.
 *
 * The core never imports an audio library; it talks to four small ports
 * (Listener, Speaker, Trigger, PromptSurface) plus a Clock. All ports are
 * event/text based so the Android implementations can marshal them over the
 * app-process bridge (JSON lines on a Unix socket) without PCM crossing it.
 */

export type Unsubscribe = () => void;

export type Language = string; // "en" | "fr" | "de" | "ja" (router ticket narrows this)

export type SpeakMode = "summary" | "full" | "off";

// ---------------------------------------------------------------- Clock

export interface Clock {
	now(): number;
	/** Schedules `fn`; returns a cancel function. */
	setTimeout(fn: () => void, ms: number): () => void;
}

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => {
		const t = setTimeout(fn, ms);
		return () => clearTimeout(t);
	},
};

// ---------------------------------------------------------------- Listener (mic + VAD + STT)

export interface Transcript {
	text: string;
	language: Language;
	/** 0..1 */
	confidence: number;
}

export type ListenerEvent =
	| { type: "level"; level: number }
	/** VAD decided the utterance is over; a `transcript` event follows. */
	| { type: "utterance-end" }
	/** Final transcript. Empty text = nothing usable (silence / hallucination filtered). */
	| { type: "transcript"; transcript: Transcript }
	| { type: "error"; message: string };

export interface Listener {
	/** Begin capture. */
	start(): void | Promise<void>;
	/** End capture now; a `transcript` event follows. */
	stop(): void;
	/** Discard capture; no transcript event follows. */
	cancel(): void;
	subscribe(handler: (e: ListenerEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------- Speaker (TTS + playback)

export interface SpeakChunk {
	text: string;
	language: Language;
	/** One-off Supertonic speaker id (voice samples); fallback providers ignore it. Absent = the configured voice. */
	voice?: number;
	/** Silence to play after this chunk (ms); absent on the last chunk. */
	pauseAfterMs?: number;
}

export interface SpeakJob {
	/** Assigned by the controller; every Speaker event echoes it so stale events can be dropped. */
	id: number;
	chunks: SpeakChunk[];
	/** Long-form reading: optional PCM tap and/or silent (no playback) rendering. Default: play, no tap. */
	output?: SpeakOutput;
}

export interface SpeakOutput {
	/** false = synthesize only (no player; no back-pressure). Default true. */
	play?: boolean;
	/** Receives every PCM block of the job as s16le mono at ONE rate (silences included), in order. */
	tap?(pcm: Uint8Array, sampleRate: number): void;
}

export type SpeakerEvent =
	| { type: "started"; jobId: number }
	| { type: "chunk-done"; jobId: number; index: number }
	| { type: "finished"; jobId: number }
	| { type: "error"; jobId: number; message: string };

export interface Speaker {
	speak(job: SpeakJob): void;
	/** Stops playback immediately and aborts synthesis. No `finished` event follows for the cancelled job. */
	cancel(): void;
	subscribe(handler: (e: SpeakerEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------- Trigger (push-to-talk)

export type TriggerEvent = { type: "press" } | { type: "cancel" };

export interface Trigger {
	subscribe(handler: (e: TriggerEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------- PromptSurface (pi questions / permission prompts)

export interface PromptOption {
	label: string;
	description?: string;
	destructive?: boolean;
}

export interface PromptDescriptor {
	id: string;
	/** question = pick/answer (ask_user_question, ctx.ui.select); permission = yes/no (ctx.ui.confirm); input = free text (ctx.ui.input). */
	kind: "question" | "permission" | "input";
	text: string;
	options: PromptOption[];
	multiSelect?: boolean;
	destructive?: boolean;
	/** A question can also be answered with free text ("something else: ..."). Default true for kind "question". */
	freeText?: boolean;
}

export type PromptAnswer =
	| { kind: "options"; indices: number[] }
	| { kind: "yes" }
	| { kind: "no" }
	| { kind: "freetext"; text: string }
	| { kind: "cancel" };

export type PromptSurfaceEvent = { type: "open"; prompt: PromptDescriptor } | { type: "closed"; id: string };

export interface PromptSurface {
	subscribe(handler: (e: PromptSurfaceEvent) => void): Unsubscribe;
	/** Inject the answer into the open prompt (keystrokes on desktop). Rejects if the prompt is gone. */
	submit(id: string, answer: PromptAnswer): Promise<void>;
	/** Stop handling this prompt; leave it for the keyboard. */
	release(id: string): void;
}

// ---------------------------------------------------------------- Pluggable pure strategies (later tickets replace the defaults)

export type AnswerVerdict =
	| { kind: "accept"; answer: PromptAnswer }
	| { kind: "unclear" }
	| { kind: "needs-confirm" };

export interface AnswerParseContext {
	/** True when the previous answer was destructive/ambiguous and an explicit confirm is required now. */
	confirming: boolean;
}

export type AnswerParser = (transcript: Transcript, prompt: PromptDescriptor, ctx: AnswerParseContext) => AnswerVerdict;

export type SpeechPlanner = (replyText: string, mode: SpeakMode, language: Language) => SpeakChunk[];

export type PromptDescriber = (prompt: PromptDescriptor, opts: { confirming: boolean; language: Language }) => SpeakChunk[];

// ---------------------------------------------------------------- TtsProvider (inside the Speaker)

export interface PcmChunk {
	/** Mono float samples in [-1, 1]. The consumer owns the array. */
	samples: Float32Array;
	sampleRate: number;
}

export interface SynthesizeRequest {
	text: string;
	language: Language;
	/** Provider-specific voice id (Supertonic: speaker id 0-9; others may name voices); undefined = provider default. */
	voice: number | string | undefined;
	speed: number;
}

export interface SynthesizeResult {
	/** Seconds of audio delivered through `onChunk`. */
	audioSeconds: number;
	/** Wall-clock milliseconds spent synthesizing (for RTF). */
	synthMs: number;
}

/**
 * A text-to-speech engine. `synthesize` streams PCM through `onChunk` as it is produced and resolves when
 * done. When `signal` aborts it stops as soon as the engine allows and resolves (never rejects) with what was
 * delivered so far. A future local-HTTP provider implements the same interface.
 */
export interface TtsProvider {
	readonly name: string;
	supports(language: Language): boolean;
	/** True when the provider can synthesize now (model present). */
	isReady(): boolean;
	/** Human-readable fix when `isReady()` is false. */
	notReadyMessage(): string;
	/** Optional: load the engine ahead of the first request. */
	warmUp?(): Promise<void>;
	synthesize(req: SynthesizeRequest, onChunk: (chunk: PcmChunk) => void, signal: AbortSignal): Promise<SynthesizeResult>;
}
