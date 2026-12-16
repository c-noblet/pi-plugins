/**
 * Fallback TtsProviders on sherpa-onnx-node's OfflineTts: Piper/VITS voices for fr and de, Kokoro (multi-lang v1.0)
 * for ja. Each "voice pack" is one provider with its own model dir (~/.pi/models/<dirName>/, downloaded on demand),
 * one lazily created engine, and the same contract as Supertonic: supports / isReady / synthesize (streams PCM through
 * the progress callback, abort resolves) / warmUp. A load or synthesis error REJECTS; the Speaker then falls back to
 * the next ready provider (speaker.ts), so nothing here swallows failures.
 *
 * Model facts (checked against the sherpa-onnx `tts-models` release and the extracted files, see README):
 * Piper fr siwis-medium / de thorsten-medium int8 are 22.05 kHz, one speaker; Kokoro multi-lang v1.0 int8 is 24 kHz
 * with 54 speakers (ja: jf_alpha 37, jf_gongitsune 38, jf_nezumi 39, jf_tebukuro 40, jm_kumo 41).
 */
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Language, PcmChunk, SynthesizeRequest, SynthesizeResult, TtsProvider } from "../../core/types.ts";
import { MANIFEST } from "./model-manifest.ts";
import { ensureArchiveInstalled, nonEmpty, type ArchiveSpec, type DownloadDeps, type TtsDownloadProgress } from "./model-download.ts";

export interface VoicePack {
	/** Provider name, also the value of config `providers.{lang}`. */
	name: string;
	label: string;
	languages: readonly Language[];
	/** Folder under ~/.pi/models/. */
	dirName: string;
	/** sherpa-onnx release asset (without .tar.bz2) = folder name inside the archive. */
	archive: string;
	family: "piper" | "kokoro";
	/** Speaker used when the config names none. */
	defaultVoice: number;
	numSpeakers: number;
	/** Named voices -> speaker id (Kokoro). */
	voiceNames?: Readonly<Record<string, number>>;
	/** espeak language code the Kokoro model phonemizes with (fixed per engine). */
	espeakLang?: string;
	/** Rounded archive size, for messages. */
	sizeMb: number;
	/** Voice/data licence, for messages and the README. */
	licence: string;
}

export const KOKORO_JA_VOICES = { jf_alpha: 37, jf_gongitsune: 38, jf_nezumi: 39, jf_tebukuro: 40, jm_kumo: 41 } as const;

export const VOICE_PACKS: readonly VoicePack[] = [
	{
		name: "piper-fr", label: "Piper fr_FR siwis (medium, int8)", languages: ["fr"], dirName: "piper-fr-siwis",
		archive: "vits-piper-fr_FR-siwis-medium-int8", family: "piper", defaultVoice: 0, numSpeakers: 1, sizeMb: 21, licence: "CC BY 4.0 (SIWIS dataset)",
	},
	{
		name: "piper-de", label: "Piper de_DE thorsten (medium, int8)", languages: ["de"], dirName: "piper-de-thorsten",
		archive: "vits-piper-de_DE-thorsten-medium-int8", family: "piper", defaultVoice: 0, numSpeakers: 1, sizeMb: 21, licence: "CC0 (Thorsten-Voice dataset)",
	},
	{
		name: "kokoro-ja", label: "Kokoro multi-lang v1.0 (int8), Japanese voices", languages: ["ja"], dirName: "kokoro-multi-lang",
		archive: "kokoro-int8-multi-lang-v1_0", family: "kokoro", defaultVoice: KOKORO_JA_VOICES.jf_alpha, numSpeakers: 54,
		voiceNames: KOKORO_JA_VOICES, espeakLang: "ja", sizeMb: 147, licence: "Apache-2.0 (weights); ja voices trained on Koniwa tnc (CC BY 3.0) and an undisclosed set",
	},
];

export const packByName = (name: string): VoicePack | undefined => VOICE_PACKS.find((p) => p.name === name);

export interface VoicePackPaths {
	dir: string;
	model: string;
	tokens: string;
	dataDir: string;
	/** Kokoro only. */
	voices?: string;
}

export const defaultPackDir = (pack: VoicePack, home: string = homedir()): string => join(home, ".pi", "models", pack.dirName);

/** Complete model in exactly `dir` (undefined = missing or incomplete). */
export function packPathsAt(pack: VoicePack, dir: string): VoicePackPaths | undefined {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return undefined;
	}
	const dataDir = join(dir, "espeak-ng-data");
	const tokens = join(dir, "tokens.txt");
	if (!nonEmpty(tokens) || !nonEmpty(join(dataDir, "phontab"))) return undefined;
	if (pack.family === "kokoro") {
		const model = join(dir, "model.int8.onnx");
		const voices = join(dir, "voices.bin");
		return nonEmpty(model) && nonEmpty(voices) ? { dir, model, tokens, dataDir, voices } : undefined;
	}
	const onnx = names.find((n) => n.endsWith(".onnx"));
	return onnx && nonEmpty(join(dir, onnx)) ? { dir, model: join(dir, onnx), tokens, dataDir } : undefined;
}

/** An install in `baseDir` itself or in `baseDir/<archive>/`. */
export const findPackModel = (pack: VoicePack, baseDir: string): VoicePackPaths | undefined =>
	packPathsAt(pack, baseDir) ?? packPathsAt(pack, join(baseDir, pack.archive));

export const packMissingMessage = (pack: VoicePack, dir: string): string =>
	`handsfree: ${pack.label} model not found in ${dir}. Run /handsfree download ${pack.name} (about ${pack.sizeMb} MB).`;

const archiveSpec = (pack: VoicePack): ArchiveSpec<VoicePackPaths> => ({
	name: pack.archive,
	url: MANIFEST[pack.name]?.url ?? "",
	sha256: MANIFEST[pack.name]?.sha256,
	label: pack.label,
	innerPrefix: pack.archive,
	at: (dir) => packPathsAt(pack, dir),
	find: (baseDir) => findPackModel(pack, baseDir),
});

/** Downloads (if needed) the pack into `baseDir/<archive>/` through the shared helper; sentinel + progress as for Supertonic. */
export const ensurePackDownloaded = (pack: VoicePack, baseDir: string, onProgress: (p: TtsDownloadProgress) => void, signal?: AbortSignal, deps: DownloadDeps = {}): Promise<VoicePackPaths> =>
	ensureArchiveInstalled(archiveSpec(pack), baseDir, onProgress, signal, deps);

/** Voice setting (number, numeric string, or a pack voice name) -> speaker id; anything else = the pack default. */
export function resolvePackSid(pack: VoicePack, voice: string | number | undefined): number {
	const named = typeof voice === "string" ? pack.voiceNames?.[voice.trim()] : undefined;
	if (named !== undefined) return named;
	const n = typeof voice === "string" && /^\d+$/.test(voice.trim()) ? Number(voice) : voice;
	return typeof n === "number" && Number.isInteger(n) && n >= 0 && n < pack.numSpeakers ? n : pack.defaultVoice;
}

interface TtsHandle {
	sampleRate: number;
	generateAsync(req: {
		text: string;
		sid: number;
		speed: number;
		enableExternalBuffer: boolean;
		onProgress: (info: { samples: Float32Array; progress: number }) => number | boolean | void;
	}): Promise<{ samples: Float32Array; sampleRate: number }>;
}
export interface SherpaVoiceNs {
	OfflineTts: { createAsync(config: unknown): Promise<TtsHandle> };
}

async function loadSherpa(): Promise<SherpaVoiceNs> {
	const mod = (await import("sherpa-onnx-node")) as unknown as { default?: SherpaVoiceNs } & SherpaVoiceNs;
	return mod.default ?? mod;
}

export interface VoicePackOptions {
	pack: VoicePack;
	/** Model dir (config `models.<name>`, default ~/.pi/models/<dirName>); re-read so a download made later is noticed. */
	dir(): string;
	numThreads(): number;
	/** Test seam: replaces the real sherpa-onnx-node module. */
	loadSherpa?: () => Promise<SherpaVoiceNs>;
}

export function modelConfig(pack: VoicePack, m: VoicePackPaths, numThreads: number): unknown {
	const model =
		pack.family === "kokoro"
			? { kokoro: { model: m.model, voices: m.voices, tokens: m.tokens, dataDir: m.dataDir, lexicon: "", lang: pack.espeakLang ?? "en-us" } }
			: { vits: { model: m.model, tokens: m.tokens, dataDir: m.dataDir } };
	return { model: { ...model, numThreads, provider: "cpu" }, maxNumSentences: 1 };
}

export function createVoicePackProvider(o: VoicePackOptions): TtsProvider {
	const { pack } = o;
	let found: VoicePackPaths | undefined;
	let foundDir: string | undefined;
	const model = (): VoicePackPaths | undefined => {
		const dir = o.dir();
		if (found && foundDir === dir) return found;
		found = findPackModel(pack, dir);
		foundDir = dir;
		return found;
	};
	let engine: Promise<TtsHandle> | undefined;

	function load(): Promise<TtsHandle> {
		engine ??= (async () => {
			const m = model();
			if (!m) throw new Error(packMissingMessage(pack, o.dir()));
			const ns = await (o.loadSherpa ?? loadSherpa)();
			return ns.OfflineTts.createAsync(modelConfig(pack, m, o.numThreads()));
		})();
		engine.catch(() => (engine = undefined)); // a failed load can be retried (e.g. after a repaired download)
		return engine;
	}

	let queue: Promise<unknown> = Promise.resolve(); // one generateAsync at a time on a handle

	return {
		name: pack.name,
		supports: (l) => pack.languages.includes(l),
		isReady: () => model() !== undefined,
		notReadyMessage: () => packMissingMessage(pack, o.dir()),
		warmUp: async () => void (await load()),
		synthesize(req: SynthesizeRequest, onChunk: (c: PcmChunk) => void, signal: AbortSignal): Promise<SynthesizeResult> {
			const run = async (): Promise<SynthesizeResult> => {
				if (signal.aborted) return { audioSeconds: 0, synthMs: 0 };
				const tts = await load();
				if (signal.aborted) return { audioSeconds: 0, synthMs: 0 };
				const t0 = performance.now();
				let audio = 0;
				const deliver = (samples: Float32Array): void => {
					const copy = Float32Array.from(samples); // the native buffer may be reused after the callback returns
					audio += copy.length / tts.sampleRate;
					onChunk({ samples: copy, sampleRate: tts.sampleRate });
				};
				const result = await tts.generateAsync({
					text: req.text,
					sid: resolvePackSid(pack, req.voice),
					speed: req.speed,
					enableExternalBuffer: false,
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

/** All fallback providers of the catalogue, with `models.<name>` overrides from the config. */
export function createFallbackProviders(o: { numThreads(): number; modelDir?(name: string): string | undefined; loadSherpa?: () => Promise<SherpaVoiceNs> }): TtsProvider[] {
	return VOICE_PACKS.map((pack) =>
		createVoicePackProvider({ pack, dir: () => o.modelDir?.(pack.name) ?? defaultPackDir(pack), numThreads: o.numThreads, loadSherpa: o.loadSherpa }),
	);
}

