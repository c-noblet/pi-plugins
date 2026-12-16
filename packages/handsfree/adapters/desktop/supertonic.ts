/**
 * Supertonic 3 TtsProvider on sherpa-onnx-node's OfflineTts (int8, CPU, 44.1 kHz, 10 speakers).
 *
 * `generateAsync` runs the synthesis on a native worker thread, so pi's event loop is never blocked; the
 * progress callback (one per internal chunk of the model, roughly one per sentence/300 chars) delivers
 * PCM as it is produced, and returning 0 from it aborts the synthesis. Language is per call
 * (`extra.lang`), not per voice. Desktop measurements: RTF ~0.15-0.17 at 4 threads (see
 * ~/.pi/research/supertonic-test/REPORT.md).
 */
import type { PcmChunk, SynthesizeRequest, SynthesizeResult, TtsProvider } from "../../core/types.ts";
import { findSupertonicModel, ttsModelMissingMessage, type SupertonicPaths } from "./tts-model.ts";

export const SUPERTONIC_LANGUAGES = ["en", "fr", "de", "ja"] as const;
export const DEFAULT_SID = 6;
export const NUM_SPEAKERS = 10;

export interface SupertonicOptions {
	dir: string;
	numThreads(): number;
	numSteps(): number;
	/** Test seam: replaces the real sherpa-onnx-node module. */
	loadSherpa?: () => Promise<SherpaTtsNs>;
}

interface TtsHandle {
	sampleRate: number;
	numSpeakers: number;
	generateAsync(req: {
		text: string;
		enableExternalBuffer: boolean;
		generationConfig: unknown;
		onProgress: (info: { samples: Float32Array; progress: number }) => number | boolean | void;
	}): Promise<{ samples: Float32Array; sampleRate: number }>;
}
export interface SherpaTtsNs {
	OfflineTts: { createAsync(config: unknown): Promise<TtsHandle> };
	GenerationConfig: new (opts: Record<string, unknown>) => unknown;
}

async function loadSherpa(): Promise<SherpaTtsNs> {
	const mod = (await import("sherpa-onnx-node")) as unknown as { default?: SherpaTtsNs } & SherpaTtsNs;
	return mod.default ?? mod;
}

/** Voice setting (number, numeric string) -> speaker id; anything else = default. */
export function resolveSid(voice: string | number | undefined): number | undefined {
	const n = typeof voice === "string" && /^\d+$/.test(voice.trim()) ? Number(voice) : voice;
	return typeof n === "number" && Number.isInteger(n) && n >= 0 && n < NUM_SPEAKERS ? n : undefined;
}

export function createSupertonicProvider(o: SupertonicOptions): TtsProvider {
	let paths: SupertonicPaths | undefined;
	let engine: Promise<{ tts: TtsHandle; ns: SherpaTtsNs }> | undefined;
	const model = (): SupertonicPaths | undefined => (paths ??= findSupertonicModel(o.dir));

	function load(): Promise<{ tts: TtsHandle; ns: SherpaTtsNs }> {
		engine ??= (async () => {
			const m = model();
			if (!m) throw new Error(ttsModelMissingMessage(o.dir));
			const ns = await (o.loadSherpa ?? loadSherpa)();
			const tts = await ns.OfflineTts.createAsync({
				model: {
					supertonic: {
						durationPredictor: m.durationPredictor, textEncoder: m.textEncoder, vectorEstimator: m.vectorEstimator,
						vocoder: m.vocoder, ttsJson: m.ttsJson, unicodeIndexer: m.unicodeIndexer, voiceStyle: m.voiceStyle,
					},
					numThreads: o.numThreads(),
					provider: "cpu",
				},
				maxNumSentences: 1,
			});
			return { tts, ns };
		})();
		engine.catch(() => (engine = undefined)); // a failed load can be retried
		return engine;
	}

	// One generateAsync at a time on a handle.
	let queue: Promise<unknown> = Promise.resolve();

	return {
		name: "supertonic-3",
		supports: (l) => (SUPERTONIC_LANGUAGES as readonly string[]).includes(l),
		isReady: () => model() !== undefined,
		notReadyMessage: () => ttsModelMissingMessage(o.dir),
		warmUp: async () => void (await load()),
		synthesize(req: SynthesizeRequest, onChunk: (c: PcmChunk) => void, signal: AbortSignal): Promise<SynthesizeResult> {
			const run = async (): Promise<SynthesizeResult> => {
				if (signal.aborted) return { audioSeconds: 0, synthMs: 0 };
				const { tts, ns } = await load();
				if (signal.aborted) return { audioSeconds: 0, synthMs: 0 };
				const t0 = performance.now();
				let audio = 0;
				const deliver = (samples: Float32Array): void => {
					// Copy: the native buffer may be reused after the callback returns.
					const copy = Float32Array.from(samples);
					audio += copy.length / tts.sampleRate;
					onChunk({ samples: copy, sampleRate: tts.sampleRate });
				};
				const result = await tts.generateAsync({
					text: req.text,
					enableExternalBuffer: false,
					generationConfig: new ns.GenerationConfig({
						sid: resolveSid(req.voice) ?? DEFAULT_SID,
						speed: req.speed,
						numSteps: o.numSteps(),
						extra: { lang: req.language },
					}),
					onProgress: ({ samples }) => {
						if (signal.aborted) return 0;
						deliver(samples);
						return 1;
					},
				});
				// Engines that finish without a progress callback still return the audio.
				if (audio === 0 && !signal.aborted && result.samples.length > 0) deliver(result.samples);
				return { audioSeconds: audio, synthMs: performance.now() - t0 };
			};
			const p = queue.then(run, run);
			queue = p.catch(() => {});
			return p;
		},
	};
}
