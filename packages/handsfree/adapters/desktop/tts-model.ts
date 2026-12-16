/**
 * Supertonic 3 (int8) model: lookup in ~/.pi/models/supertonic-3/ and one-command download.
 *
 * An existing install is reused as-is (the model dir may hold the extracted
 * `sherpa-onnx-supertonic-3-tts-int8-*` folder, or the files directly). A download goes
 * archive.part -> archive -> extracted into a temp dir -> renamed into place -> `.download-complete`
 * sentinel (same convention as rpiv-voice), so an interrupted download never looks installed.
 * Checksum (pinned in model-manifest.ts) and resume live in the shared helper.
 */
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MANIFEST, SUPERTONIC_ARCHIVE } from "./model-manifest.ts";
import { SENTINEL_FILE, ensureArchiveInstalled, nonEmpty, tarExtract, type ArchiveSpec, type DownloadDeps, type TtsDownloadProgress } from "./model-download.ts";

// The download helper is shared with the fallback providers; re-exported so existing imports keep working.
export { SENTINEL_FILE, tarExtract };
export type { DownloadDeps, TtsDownloadProgress };

export const SUPERTONIC_NAME = SUPERTONIC_ARCHIVE;
export const SUPERTONIC_URL = MANIFEST.supertonic!.url;

export interface SupertonicPaths {
	dir: string;
	durationPredictor: string;
	textEncoder: string;
	vectorEstimator: string;
	vocoder: string;
	ttsJson: string;
	unicodeIndexer: string;
	voiceStyle: string;
}

const FILES = {
	durationPredictor: "duration_predictor.int8.onnx",
	textEncoder: "text_encoder.int8.onnx",
	vectorEstimator: "vector_estimator.int8.onnx",
	vocoder: "vocoder.int8.onnx",
	ttsJson: "tts.json",
	unicodeIndexer: "unicode_indexer.bin",
	voiceStyle: "voice.bin",
} as const;

export function defaultTtsDir(home: string = homedir()): string {
	return join(home, ".pi", "models", "supertonic-3");
}

function pathsIn(dir: string): SupertonicPaths | undefined {
	const p = { dir } as SupertonicPaths;
	for (const [k, f] of Object.entries(FILES)) {
		const full = join(dir, f);
		if (!nonEmpty(full)) return undefined;
		(p as unknown as Record<string, string>)[k] = full;
	}
	return p;
}

/** Complete model in `baseDir` itself or in a `sherpa-onnx-supertonic-3*` subfolder (newest name first). */
export function findSupertonicModel(baseDir: string): SupertonicPaths | undefined {
	const direct = pathsIn(baseDir);
	if (direct) return direct;
	let subs: string[];
	try {
		subs = readdirSync(baseDir).filter((n) => n.startsWith("sherpa-onnx-supertonic-3")).sort().reverse();
	} catch {
		return undefined;
	}
	for (const s of subs) {
		const p = pathsIn(join(baseDir, s));
		if (p) return p;
	}
	return undefined;
}

export function ttsModelMissingMessage(dir: string): string {
	return `handsfree: Supertonic TTS model not found in ${dir}. Run /handsfree download tts (about 129 MB).`;
}

const SPEC: ArchiveSpec<SupertonicPaths> = {
	name: SUPERTONIC_NAME,
	url: SUPERTONIC_URL,
	sha256: MANIFEST.supertonic!.sha256,
	label: "Supertonic",
	innerPrefix: "sherpa-onnx-supertonic-3",
	at: pathsIn,
	find: findSupertonicModel,
};

/** Downloads + installs the model into `baseDir/<SUPERTONIC_NAME>/`. Returns the paths; reuses an existing install. */
export const ensureSupertonicDownloaded = (baseDir: string, onProgress: (p: TtsDownloadProgress) => void, signal?: AbortSignal, deps: DownloadDeps = {}): Promise<SupertonicPaths> =>
	ensureArchiveInstalled(SPEC, baseDir, onProgress, signal, deps);
