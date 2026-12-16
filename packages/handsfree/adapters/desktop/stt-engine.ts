/**
 * Thin typed wrapper around sherpa-onnx-node's OfflineRecognizer (Whisper base multilingual int8).
 * Adapted from @juicesharp/rpiv-voice (MIT, see ../../THIRD_PARTY_LICENSES.md); differences:
 * returns the detected language (`result.lang`), no dependency on rpiv config.
 *
 * Decode is async napi work (event loop stays responsive) and calls are FIFO-serialised per engine.
 */

const WHISPER_SAMPLE_RATE = 16000;
const WHISPER_FEATURE_DIM = 80;
const DEFAULT_PROVIDER = "cpu";
// Per k2-fsa/sherpa-onnx#2787: padding reduces end-of-chunk hallucinated punctuation for clips < 30 s.
const DEFAULT_TAIL_PADDINGS = 1000;

export interface SttEngineConfig {
	encoderPath: string;
	decoderPath: string;
	tokensPath: string;
	/** ISO 639-1 hint. Undefined = Whisper auto-detects per utterance. */
	language?: string;
	numThreads?: number;
}

export interface SttResult {
	text: string;
	/** ISO 639-1 code from Whisper's language detection ("" when the model reported none). */
	language: string;
}

export interface SttEngine {
	recognize(samples: Float32Array, sampleRate: number): Promise<SttResult>;
}

interface SherpaResult {
	text: string;
	lang?: string;
}
interface SherpaRecognizer {
	createStream(): { acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void };
	decodeAsync(stream: unknown): Promise<SherpaResult>;
}
interface SherpaNs {
	OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> };
}

/** sherpa-onnx-node is CJS: under ESM the namespace lands on `.default`. */
async function loadSherpa(): Promise<SherpaNs> {
	const mod = (await import("sherpa-onnx-node")) as unknown as { default?: SherpaNs } & SherpaNs;
	return mod.default ?? mod;
}

/** Whisper emits e.g. "en" or "<|en|>" depending on version: normalise to a bare code. */
export function normalizeLang(lang: string | undefined): string {
	return (lang ?? "").replace(/[<|>\s]/g, "").toLowerCase();
}

export async function createSttEngine(config: SttEngineConfig): Promise<SttEngine> {
	const ns = await loadSherpa();
	const recognizer = await ns.OfflineRecognizer.createAsync({
		featConfig: { sampleRate: WHISPER_SAMPLE_RATE, featureDim: WHISPER_FEATURE_DIM },
		modelConfig: {
			whisper: {
				encoder: config.encoderPath,
				decoder: config.decoderPath,
				tailPaddings: DEFAULT_TAIL_PADDINGS,
				...(config.language ? { language: config.language } : {}),
			},
			tokens: config.tokensPath,
			numThreads: config.numThreads ?? 4,
			provider: DEFAULT_PROVIDER,
		},
	});

	let queue: Promise<void> = Promise.resolve();
	return {
		async recognize(samples, sampleRate) {
			if (samples.length === 0) return { text: "", language: "" };
			const previous = queue;
			let release!: () => void;
			queue = new Promise<void>((r) => (release = r));
			await previous;
			try {
				const stream = recognizer.createStream();
				stream.acceptWaveform({ samples, sampleRate });
				const result = await recognizer.decodeAsync(stream);
				return { text: result.text.trim(), language: normalizeLang(result.lang) };
			} finally {
				release();
			}
		},
	};
}
