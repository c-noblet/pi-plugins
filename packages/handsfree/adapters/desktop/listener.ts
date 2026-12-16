/**
 * Desktop Listener: MicSource + VAD + SttEngine behind the Listener port.
 *
 * Pure of audio libraries: the mic and the STT engine are injected, so tests drive it with fakes.
 * Flow: start() opens the mic (and warms the STT engine in parallel) -> PCM chunks are buffered ->
 * the mic's VAD "silence" (or stop(), the 28 s cap, or the no-speech timeout) ends the utterance ->
 * transcribe -> hallucination filter -> `transcript` event. cancel() discards everything.
 *
 * Every failure becomes ONE `error` event (or a rejected start()) and the listener returns to idle,
 * never wedged: a new start() always works.
 */
import type { Clock, Listener, ListenerEvent, Unsubscribe } from "../../core/types.ts";
import { isHallucination } from "./hallucination.ts";
import { bufferToFloat32, computeRmsInt16, createDcBlocker } from "./pcm.ts";
import type { SttEngine } from "./stt-engine.ts";

export const SAMPLE_RATE = 16000;

/** What the Listener needs from a mic (decibri adapter in production). 16 kHz mono Int16 LE. */
export interface MicStream {
	on(event: "data", listener: (chunk: Buffer) => void): unknown;
	on(event: "silence" | "speech", listener: () => void): unknown;
	once(event: "end" | "error" | "close", listener: (err?: Error) => void): unknown;
	stop(): void;
}

export interface DesktopListenerDeps {
	clock: Clock;
	openMic(): Promise<MicStream>;
	/** Loads (once) and returns the engine. Rejects with a user-readable message if the model is missing. */
	getStt(): Promise<SttEngine>;
	/** Synchronous check run by start() so a missing model fails fast, before anything is captured. */
	preflight?(): void;
	/** Whisper handles < 30 s per window: cut the utterance before that. */
	maxUtteranceMs?: number;
	/** No speech at all after this long -> end the utterance (empty transcript). */
	noSpeechTimeoutMs?: number;
	/** Shorter than this (of audio) is dropped as a mis-press. */
	minAudioMs?: number;
	/** Whole-utterance RMS (0..1) below this is treated as silence without calling Whisper. */
	rmsFloor?: number;
	/** Per-chunk RMS (0..1) at/above this counts as "loud" (speech evidence independent of the mic's VAD). */
	speechRms?: number;
	/** Number of loud 100 ms chunks that count as speech when the mic's VAD never fired. */
	loudChunksForSpeech?: number;
	/**
	 * Audio dropped right after the mic opens. Capture paths can deliver a DC step / decaying offset for the
	 * first ~0.5 s (observed on ALSA-via-PipeWire here) that Whisper turns into text like "1/2".
	 */
	warmupMs?: number;
	/** Fixed value: Whisper (sherpa offline) exposes no confidence score. */
	confidence?: number;
}

export type DesktopListener = Omit<Listener, "start"> & { start(): Promise<void>; dispose(): void };

class MicError extends Error {}

export function friendlyMicError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	if (/busy|in use|already|exclusive/i.test(raw)) return `handsfree: microphone is busy (another app is using it): ${raw}`;
	if (/no (default )?(input )?device|no such|not found|no input|unavailable|NoDevice/i.test(raw)) return `handsfree: no microphone found: ${raw}`;
	return `handsfree: microphone unavailable: ${raw}`;
}

export function createDesktopListener(deps: DesktopListenerDeps): DesktopListener {
	const maxMs = deps.maxUtteranceMs ?? 28_000;
	const noSpeechMs = deps.noSpeechTimeoutMs ?? 15_000;
	const minAudioMs = deps.minAudioMs ?? 300;
	const rmsFloor = deps.rmsFloor ?? 0.005;
	const speechRms = deps.speechRms ?? 0.03;
	const loudNeeded = deps.loudChunksForSpeech ?? 5;
	const warmupMs = deps.warmupMs ?? 400;
	const confidence = deps.confidence ?? 0.9;

	const handlers = new Set<(e: ListenerEvent) => void>();
	const emit = (e: ListenerEvent): void => {
		for (const h of [...handlers]) h(e);
	};

	/** Bumped by every start/cancel/finish: stale async work compares against it and drops out. */
	let gen = 0;
	let active: { gen: number; mic: MicStream | undefined; chunks: Buffer[]; vadSpeech: boolean; loud: number; skippedMs: number; ended: boolean; dc: (c: Buffer) => Buffer } | undefined;
	let cancelTimers: Array<() => void> = [];

	const clearTimers = (): void => {
		for (const c of cancelTimers) c();
		cancelTimers = [];
	};

	function closeMic(a: NonNullable<typeof active>): void {
		const mic = a.mic;
		a.mic = undefined;
		try {
			mic?.stop();
		} catch {
			// already closed
		}
	}

	function fail(g: number, message: string): void {
		if (g !== gen) return;
		const a = active;
		gen++;
		active = undefined;
		clearTimers();
		if (a) closeMic(a);
		emit({ type: "error", message });
	}

	const heardSpeech = (a: { vadSpeech: boolean; loud: number }): boolean => a.vadSpeech || a.loud >= loudNeeded;

	/** Ends capture (once) and transcribes what was heard. `announce` = emit utterance-end first (VAD / caps). */
	async function finish(g: number, announce: boolean): Promise<void> {
		const a = active;
		if (!a || a.gen !== g || a.ended) return;
		a.ended = true;
		clearTimers();
		closeMic(a);
		if (announce) emit({ type: "utterance-end" });
		const audio = Buffer.concat(a.chunks);
		a.chunks = [];
		try {
			const durationMs = (audio.length / 2 / SAMPLE_RATE) * 1000;
			// No VAD speech and not enough loud audio: noise / DC drift / a mis-press. Don't ask Whisper (it hallucinates).
			if (!heardSpeech(a) || durationMs < minAudioMs || computeRmsInt16(audio) < rmsFloor) return done(g, "", "");
			const engine = await deps.getStt();
			if (g !== gen) return; // cancelled while the engine loaded
			const r = await engine.recognize(bufferToFloat32(audio), SAMPLE_RATE);
			if (g !== gen) return; // cancelled while decoding
			if (isHallucination(r.text)) return done(g, "", r.language);
			done(g, r.text, r.language);
		} catch (err) {
			fail(g, err instanceof Error && err.message.startsWith("handsfree:") ? err.message : `handsfree: transcription failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	function done(g: number, text: string, language: string): void {
		if (g !== gen) return;
		active = undefined;
		gen++;
		emit({ type: "transcript", transcript: { text, language: language || "en", confidence: text ? confidence : 0 } });
	}

	async function start(): Promise<void> {
		if (active) return; // already capturing
		deps.preflight?.(); // throws -> controller reports it once and returns to idle
		const g = ++gen;
		const a = { gen: g, mic: undefined as MicStream | undefined, chunks: [] as Buffer[], vadSpeech: false, loud: 0, skippedMs: 0, ended: false, dc: createDcBlocker() };
		active = a;
		// Warm the engine while the user starts talking; errors surface in finish().
		deps.getStt().catch(() => {});
		cancelTimers.push(
			deps.clock.setTimeout(() => void finish(g, true), maxMs),
			deps.clock.setTimeout(() => {
				if (!heardSpeech(a)) void finish(g, true);
			}, noSpeechMs),
		);
		let mic: MicStream;
		try {
			mic = await deps.openMic();
		} catch (err) {
			if (g === gen) {
				active = undefined;
				gen++;
				clearTimers();
			}
			throw new MicError(friendlyMicError(err));
		}
		if (g !== gen || active !== a) {
			// cancelled / ended while the mic was opening
			try {
				mic.stop();
			} catch {
				// ignore
			}
			return;
		}
		a.mic = mic;
		mic.on("data", (chunk) => {
			if (g !== gen || a.ended) return;
			const ms = (chunk.length / 2 / SAMPLE_RATE) * 1000;
			if (a.skippedMs < warmupMs) {
				a.skippedMs += ms;
				a.dc(chunk); // keep the filter state running
				return;
			}
			const clean = a.dc(chunk);
			a.chunks.push(clean);
			const rms = computeRmsInt16(clean);
			if (rms >= speechRms) a.loud++;
			emit({ type: "level", level: rms });
		});
		mic.on("speech", () => {
			if (g === gen && !a.ended && a.skippedMs >= warmupMs) a.vadSpeech = true;
		});
		// Silero (or the RMS gate) only fires `silence` after speech: that is the end of the utterance.
		mic.on("silence", () => void finish(g, true));
		mic.once("error", (err) => fail(g, friendlyMicError(err ?? "unknown error")));
	}

	const listener: DesktopListener = {
		start,
		stop() {
			const a = active;
			if (!a || a.ended) return;
			void finish(a.gen, false);
		},
		cancel() {
			const a = active;
			gen++;
			active = undefined;
			clearTimers();
			if (a) closeMic(a);
		},
		subscribe(h): Unsubscribe {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		dispose() {
			listener.cancel();
			handlers.clear();
		},
	};
	return listener;
}
