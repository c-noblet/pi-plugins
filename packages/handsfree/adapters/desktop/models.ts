/**
 * Locates the Whisper model on disk. Shares ~/.pi/models/whisper-base/ with rpiv-voice when present
 * An existing dir is reused as-is (never re-downloaded); `/handsfree download stt` installs the same layout there.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ensureArchiveInstalled, type ArchiveSpec, type DownloadDeps, type TtsDownloadProgress } from "./model-download.ts";
import { MANIFEST, WHISPER_BASE_ARCHIVE } from "./model-manifest.ts";

export interface WhisperModelPaths {
	dir: string;
	encoderPath: string;
	decoderPath: string;
	tokensPath: string;
}

export function defaultSttDir(home: string = homedir()): string {
	return join(home, ".pi", "models", "whisper-base");
}

export class ModelMissingError extends Error {
	readonly dir: string;
	constructor(dir: string) {
		super(
			`handsfree: Whisper model not found in ${dir}. Run /handsfree download stt (about 198 MB) or put the ` +
				`sherpa-onnx whisper-base int8 files (base-encoder.int8.onnx, base-decoder.int8.onnx, base-tokens.txt) there.`,
		);
		this.name = "ModelMissingError";
		this.dir = dir;
	}
}

/** Returns the model paths, or undefined when the directory lacks a complete int8 encoder/decoder/tokens set. */
export function findWhisperModel(dir: string): WhisperModelPaths | undefined {
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return undefined;
	}
	const enc = files.find((f) => f.endsWith("-encoder.int8.onnx"));
	if (!enc) return undefined;
	const prefix = enc.slice(0, -"-encoder.int8.onnx".length);
	const dec = `${prefix}-decoder.int8.onnx`;
	const tok = `${prefix}-tokens.txt`;
	if (!files.includes(dec) || !files.includes(tok)) return undefined;
	const paths = { dir, encoderPath: join(dir, enc), decoderPath: join(dir, dec), tokensPath: join(dir, tok) };
	return [paths.encoderPath, paths.decoderPath, paths.tokensPath].every(existsSync) ? paths : undefined;
}

export function requireWhisperModel(dir: string): WhisperModelPaths {
	const m = findWhisperModel(dir);
	if (!m) throw new ModelMissingError(dir);
	return m;
}

/** Installs Whisper base so the files sit directly in `sttDir` (the rpiv-voice layout); an existing complete dir is reused. */
export function ensureWhisperDownloaded(sttDir: string, onProgress: (p: TtsDownloadProgress) => void, signal?: AbortSignal, deps: DownloadDeps = {}): Promise<WhisperModelPaths> {
	const m = MANIFEST["whisper-base"]!;
	const spec: ArchiveSpec<WhisperModelPaths> = {
		name: basename(sttDir),
		url: m.url,
		sha256: m.sha256,
		label: "Whisper base",
		innerPrefix: WHISPER_BASE_ARCHIVE,
		at: findWhisperModel,
		find: () => findWhisperModel(sttDir),
	};
	return ensureArchiveInstalled(spec, dirname(sttDir), onProgress, signal, deps);
}
