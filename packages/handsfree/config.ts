/**
 * Config loader/saver for ~/.config/handsfree/handsfree.json, with HANDSFREE_* env overrides (scalars; env wins over JSON).
 * loadConfig() = effective (file + env); loadFileConfig() = file only, the base for saveConfig so env never leaks into the JSON.
 * Crash-resistant load (malformed -> defaults + one warning), atomic save (tmp + rename, 0600 best-effort).
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { envBool, envInt, envList, envNumber, envString, loadEnvFile } from "../lib/env.ts";
import { SUPPORTED_LANGUAGES, isSupported } from "./core/speech/language.ts";
import { DEFAULT_VOICES, type RouterSettings, type VoiceId, type VoiceTable } from "./core/speech/router.ts";
import type { SpeakMode } from "./core/types.ts";

export interface HandsfreeConfig {
	enabled: boolean;
	mode: SpeakMode;
	autoSend: boolean;
	toggleKey: string;
	/** "auto" or a language code (en, fr, de, ja). */
	language: string;
	/** Legacy single voice: only seeds `voices` for languages a file does not name (and is set by `/handsfree voice <n>`). */
	voice: string | number | undefined;
	/** Voice per language (Supertonic speaker id 0-9; other providers may use names). Always all four languages. */
	voices: Record<"en" | "fr" | "de" | "ja", VoiceId>;
	speed: number;
	numThreads: number;
	/** Supertonic diffusion steps (quality vs speed; 8 = vendor default, desktop). */
	numSteps: number;
	/** Mic stays closed this long after playback (reverberation). 0 = headset. */
	echoTailMs: number;
	/** End-of-utterance silence (ms) the VAD waits for before closing the capture. */
	vadHoldoffMs: number;
	/** `/say` long reads warn (once per read) when the process RSS exceeds this many MB. */
	longFormWarnRssMb: number;
	/** Per-language TTS provider choice, e.g. { fr: "piper" }. */
	providers: Record<string, string>;
	/** Voice per non-Supertonic provider, e.g. { "kokoro-ja": "jf_alpha" } (id or name); missing = that provider's own default. */
	providerVoices: Record<string, VoiceId>;
	destructiveWords: string[];
	confirmPhrase: string;
	maxAnswerRetries: number;
	/** When answering fails or times out, decline the prompt (no / cancel) instead of leaving it for the keyboard. */
	declineOnGiveUp: boolean;
	/** Seconds a destructive confirmation stays valid before it counts as denied. */
	confirmTimeoutSec: number;
	askAutoListen: boolean;
	/** Model dir overrides: sttDir, ttsDir (Supertonic), and one per fallback provider name (e.g. "piper-fr"). */
	models: { sttDir?: string; ttsDir?: string; [providerName: string]: string | undefined };
}

export const DEFAULT_CONFIG: HandsfreeConfig = {
	enabled: false,
	mode: "summary",
	autoSend: true,
	toggleKey: "f9",
	language: "auto",
	voice: undefined,
	voices: { ...DEFAULT_VOICES },
	speed: 1,
	numThreads: 4,
	numSteps: 8,
	echoTailMs: 400,
	vadHoldoffMs: 500,
	longFormWarnRssMb: 2000,
	providers: {},
	providerVoices: {},
	destructiveWords: [
		"delete", "remove", "overwrite", "force", "drop", "reset", "discard", "wipe",
		"supprimer", "effacer", "écraser", "löschen", "überschreiben", "削除", "消去",
	],
	confirmPhrase: "confirm",
	maxAnswerRetries: 2,
	declineOnGiveUp: false,
	confirmTimeoutSec: 30,
	askAutoListen: true,
	models: {},
};

export function defaultConfig(): HandsfreeConfig {
	return structuredClone(DEFAULT_CONFIG);
}

export function configPath(home: string = homedir()): string {
	return join(home, ".config", "handsfree", "handsfree.json");
}

export interface LoadResult {
	config: HandsfreeConfig;
	/** At most one human-readable warning (malformed file or invalid fields). */
	warning?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

const isVoiceId = (v: unknown): v is VoiceId => (typeof v === "number" && Number.isInteger(v) && v >= 0) || (isStr(v) && v.trim() !== "");
const isVoiceTable = (v: unknown): v is VoiceTable =>
	isObj(v) && Object.entries(v).every(([k, x]) => isSupported(k) && isVoiceId(x));

/** Merges a parsed JSON value over the defaults; invalid fields fall back and are listed in `bad`. */
export function mergeConfig(raw: unknown, bad: string[] = []): HandsfreeConfig {
	const c = defaultConfig();
	if (!isObj(raw)) {
		bad.push("(root)");
		return c;
	}
	const take = <K extends keyof HandsfreeConfig>(key: K, ok: (v: unknown) => boolean): void => {
		if (!(key in raw)) return;
		if (ok(raw[key])) (c as unknown as Record<string, unknown>)[key] = raw[key];
		else bad.push(key);
	};
	take("enabled", (v) => typeof v === "boolean");
	take("mode", (v) => v === "summary" || v === "full" || v === "off");
	take("autoSend", (v) => typeof v === "boolean");
	take("toggleKey", (v) => isStr(v) && v.trim() !== "");
	take("language", (v) => v === "auto" || (isStr(v) && isSupported(v)));
	take("voice", (v) => v === undefined || isStr(v) || (typeof v === "number" && Number.isInteger(v) && v >= 0));
	const voicesRaw = raw.voices;
	if ("voices" in raw) {
		if (isVoiceTable(voicesRaw)) c.voices = { ...c.voices, ...voicesRaw };
		else bad.push("voices");
	}
	if (c.voice !== undefined) {
		// Legacy single voice: applies to every language the file did not name itself.
		const named = "voices" in raw && isVoiceTable(voicesRaw) ? voicesRaw : {};
		for (const l of SUPPORTED_LANGUAGES) if (!(l in named)) c.voices[l] = c.voice;
	}
	take("speed", (v) => isNum(v, 0.25, 4));
	take("numThreads", (v) => isNum(v, 1, 16) && Number.isInteger(v));
	take("numSteps", (v) => isNum(v, 1, 16) && Number.isInteger(v));
	take("echoTailMs", (v) => isNum(v, 0, 10_000));
	take("vadHoldoffMs", (v) => isNum(v, 200, 3_000));
	take("longFormWarnRssMb", (v) => isNum(v, 128, 1_000_000));
	take("providers", (v) => isObj(v) && Object.values(v).every(isStr));
	take("providerVoices", (v) => isObj(v) && Object.values(v).every(isVoiceId));
	take("destructiveWords", (v) => Array.isArray(v) && v.every(isStr));
	take("confirmPhrase", (v) => isStr(v) && v.trim() !== "");
	take("maxAnswerRetries", (v) => isNum(v, 1, 10) && Number.isInteger(v));
	take("declineOnGiveUp", (v) => typeof v === "boolean");
	take("confirmTimeoutSec", (v) => isNum(v, 3, 600));
	take("askAutoListen", (v) => typeof v === "boolean");
	take("models", (v) => isObj(v) && Object.values(v).every(isStr));
	return c;
}

/**
 * Applies HANDSFREE_* env overrides (scalar fields only) over `config`, with the same validation as mergeConfig.
 * Invalid values are ignored and their variable names pushed to `bad`. Returns a new object.
 */
export function applyEnvOverrides(config: HandsfreeConfig, env: Record<string, string | undefined> = process.env, bad: string[] = []): HandsfreeConfig {
	const c: HandsfreeConfig = { ...config, models: { ...config.models } };
	const set = (name: string, parsed: unknown, ok: boolean, apply: () => void): void => {
		if (env[name] === undefined || env[name]!.trim() === "") return;
		if (parsed !== undefined && ok) apply();
		else bad.push(name);
	};
	const b = (name: string, key: "enabled" | "autoSend" | "declineOnGiveUp" | "askAutoListen"): void => {
		const v = envBool(name, env);
		set(name, v, v !== undefined, () => void (c[key] = v!));
	};
	const num = (name: string, key: "speed" | "echoTailMs" | "vadHoldoffMs" | "confirmTimeoutSec" | "longFormWarnRssMb", min: number, max: number): void => {
		const v = envNumber(name, env);
		set(name, v, v !== undefined && isNum(v, min, max), () => void (c[key] = v!));
	};
	const int = (name: string, key: "numThreads" | "numSteps" | "maxAnswerRetries", min: number, max: number): void => {
		const v = envInt(name, env);
		set(name, v, v !== undefined && isNum(v, min, max), () => void (c[key] = v!));
	};
	b("HANDSFREE_ENABLED", "enabled");
	b("HANDSFREE_AUTO_SEND", "autoSend");
	b("HANDSFREE_DECLINE_ON_GIVE_UP", "declineOnGiveUp");
	b("HANDSFREE_ASK_AUTO_LISTEN", "askAutoListen");
	const mode = envString("HANDSFREE_MODE", env)?.toLowerCase();
	set("HANDSFREE_MODE", mode, mode === "summary" || mode === "full" || mode === "off", () => void (c.mode = mode as SpeakMode));
	const key = envString("HANDSFREE_TOGGLE_KEY", env);
	set("HANDSFREE_TOGGLE_KEY", key, true, () => void (c.toggleKey = key!));
	const lang = envString("HANDSFREE_LANGUAGE", env)?.toLowerCase();
	set("HANDSFREE_LANGUAGE", lang, lang === "auto" || (lang !== undefined && isSupported(lang)), () => void (c.language = lang!));
	num("HANDSFREE_SPEED", "speed", 0.25, 4);
	num("HANDSFREE_ECHO_TAIL_MS", "echoTailMs", 0, 10_000);
	num("HANDSFREE_VAD_HOLDOFF_MS", "vadHoldoffMs", 200, 3_000);
	num("HANDSFREE_LONG_FORM_WARN_RSS_MB", "longFormWarnRssMb", 128, 1_000_000);
	num("HANDSFREE_CONFIRM_TIMEOUT_SEC", "confirmTimeoutSec", 3, 600);
	int("HANDSFREE_NUM_THREADS", "numThreads", 1, 16);
	int("HANDSFREE_NUM_STEPS", "numSteps", 1, 16);
	int("HANDSFREE_MAX_ANSWER_RETRIES", "maxAnswerRetries", 1, 10);
	const phrase = envString("HANDSFREE_CONFIRM_PHRASE", env);
	set("HANDSFREE_CONFIRM_PHRASE", phrase, true, () => void (c.confirmPhrase = phrase!));
	const words = envList("HANDSFREE_DESTRUCTIVE_WORDS", env);
	set("HANDSFREE_DESTRUCTIVE_WORDS", words, true, () => void (c.destructiveWords = words!));
	const stt = envString("HANDSFREE_MODELS_STT_DIR", env);
	set("HANDSFREE_MODELS_STT_DIR", stt, true, () => void (c.models.sttDir = stt!));
	const tts = envString("HANDSFREE_MODELS_TTS_DIR", env);
	set("HANDSFREE_MODELS_TTS_DIR", tts, true, () => void (c.models.ttsDir = tts!));
	return c;
}

/** Loads the JSON file only (no env). Use this for anything that gets written back with saveConfig. */
export function loadFileConfig(path: string = configPath()): LoadResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { config: defaultConfig() };
		return { config: defaultConfig(), warning: `handsfree: cannot read ${path} (${(err as Error).message}); using defaults` };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { config: defaultConfig(), warning: `handsfree: ${path} is not valid JSON; using defaults` };
	}
	const bad: string[] = [];
	const config = mergeConfig(raw, bad);
	if (bad.length === 0) return { config };
	return { config, warning: `handsfree: invalid value(s) in ${path}: ${bad.join(", ")}; using defaults for those` };
}

/** Effective config: JSON file, then HANDSFREE_* env overrides (env wins). Never pass the result to saveConfig. */
export function loadConfig(path: string = configPath(), env: Record<string, string | undefined> = process.env): LoadResult {
	if (env === process.env) loadEnvFile();
	const file = loadFileConfig(path);
	const bad: string[] = [];
	const config = applyEnvOverrides(file.config, env, bad);
	const warnings = [file.warning, bad.length ? `handsfree: ignoring invalid env value(s): ${bad.join(", ")}` : undefined].filter(Boolean);
	return warnings.length ? { config, warning: warnings.join("; ") } : { config };
}

export function saveConfig(config: HandsfreeConfig, path: string = configPath()): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(tmp, 0o600);
	} catch {
		// best-effort (e.g. filesystems without modes)
	}
	renameSync(tmp, path);
}

/** The language-router view of a config (settings are re-read per spoken chunk, so `/handsfree lang|voice` apply immediately). */
export function routerSettings(c: HandsfreeConfig): RouterSettings {
	return { language: c.language, defaultLanguage: isSupported(c.language) ? c.language : "en", voices: c.voices, providers: c.providers, providerVoices: c.providerVoices };
}
