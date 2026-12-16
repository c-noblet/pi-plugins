/** Pure parsing and formatting for the /handsfree command. */
import type { LoopState } from "./core/state-machine.ts";
import { SUPPORTED_LANGUAGES, isSupported, type SupportedLanguage } from "./core/speech/language.ts";
import type { SpeakChunk, SpeakMode } from "./core/types.ts";

export const NUM_VOICES = 10;
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 2;

export type Command =
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "status" }
	/** `mode` undefined = show the current mode. */
	| { kind: "mode"; mode: SpeakMode | undefined }
	/** `key` undefined = show the current key. */
	| { kind: "key"; key: string | undefined; force: boolean }
	/** `autoSend` undefined = show the current setting. */
	| { kind: "send"; autoSend: boolean | undefined }
	/** `voice` undefined = show the current voice. `language` set = only that language (else all four, legacy). */
	| { kind: "voice"; voice: number | undefined; language?: SupportedLanguage; invalid?: string }
	/** List the 10 voices; `voice sample [<lang>] [<n>]` speaks a sample (without saving). */
	| { kind: "voiceList" }
	| { kind: "voiceSample"; language: SupportedLanguage | undefined; voice: number | undefined }
	/** `language` undefined = show the current setting. */
	| { kind: "lang"; language: "auto" | SupportedLanguage | undefined; invalid?: string }
	/** `speed` undefined = show the current speed. */
	| { kind: "speed"; speed: number | undefined; invalid?: string }
	/** Echo tail in ms ("headset" = 0); undefined = show. */
	| { kind: "tail"; ms: number | undefined; invalid?: string }
	/** VAD end-of-utterance silence in ms; undefined = show. */
	| { kind: "vad"; ms: number | undefined; invalid?: string }
	/** `provider` undefined = show; "auto" = clear the choice. `provider` is what the user typed (alias like "piper" allowed). */
	| { kind: "provider"; language: SupportedLanguage | undefined; provider: string | undefined; invalid?: string }
	/** Default voice (id or name) of a non-Supertonic provider; undefined = show; "auto" = clear. */
	| { kind: "providerVoice"; provider: string; voice: number | string | undefined }
	/** `pack` set when target is "pack": a fallback provider name or "fallbacks" (all of them). */
	| { kind: "download"; target: "tts" | "stt" | "all" | "pack"; pack?: string }
	| { kind: "sim"; args: string }
	| { kind: "unknown"; input: string };

export const DEFAULT_ECHO_TAIL_MS = 400;

export const USAGE = "Usage: /handsfree on|off|status|mode summary|full|off|key <key> [--force]|send auto|paste|lang auto|en|fr|de|ja|voice [list|sample [<lang>] [<n>]|[<lang>] <0-9>]|speed [0.5-2]|tail [<ms>|headset|speakers]|vad [<ms>]|provider <lang> <name|auto>|provider voice <name> <voice>|download [stt|tts|all|piper-fr|piper-de|kokoro-ja|fallbacks]";

export function parseCommand(args: string): Command {
	const trimmed = args.trim();
	if (trimmed === "") return { kind: "status" };
	const [head, ...rest] = trimmed.split(/\s+/);
	switch (head!.toLowerCase()) {
		case "on":
			return { kind: "on" };
		case "off":
			return { kind: "off" };
		case "status":
			return { kind: "status" };
		case "mode": {
			const arg = rest[0]?.toLowerCase();
			if (arg === undefined) return { kind: "mode", mode: undefined };
			if (rest.length === 1 && (arg === "summary" || arg === "full" || arg === "off")) return { kind: "mode", mode: arg };
			return { kind: "unknown", input: trimmed };
		}
		case "key": {
			const force = rest.includes("--force");
			const words = rest.filter((w) => w !== "--force");
			if (words.length > 1) return { kind: "unknown", input: trimmed };
			return { kind: "key", key: words[0], force };
		}
		case "send": {
			const arg = rest[0]?.toLowerCase();
			if (arg === undefined) return { kind: "send", autoSend: undefined };
			if (rest.length === 1 && (arg === "auto" || arg === "paste")) return { kind: "send", autoSend: arg === "auto" };
			return { kind: "unknown", input: trimmed };
		}
		case "lang": {
			const arg = rest[0]?.toLowerCase();
			if (arg === undefined) return { kind: "lang", language: undefined };
			if (rest.length === 1 && (arg === "auto" || isSupported(arg))) return { kind: "lang", language: arg };
			return { kind: "lang", language: undefined, invalid: `language must be one of: auto, ${SUPPORTED_LANGUAGES.join(", ")}` };
		}
		case "voice": {
			const idOf = (w: string | undefined): number => (w !== undefined && /^\d+$/.test(w) ? Number(w) : NaN);
			const bad = (invalid: string): Command => ({ kind: "voice", voice: undefined, invalid });
			const idMsg = `voice must be a number 0-${NUM_VOICES - 1}`;
			if (rest.length === 0) return { kind: "voice", voice: undefined };
			const first = rest[0]!.toLowerCase();
			if (first === "list" && rest.length === 1) return { kind: "voiceList" };
			if (first === "sample") {
				let language: SupportedLanguage | undefined;
				let voice: number | undefined;
				for (const w of rest.slice(1)) {
					const x = w.toLowerCase();
					if (isSupported(x) && language === undefined) language = x;
					else if (Number.isInteger(idOf(x)) && idOf(x) < NUM_VOICES && voice === undefined) voice = idOf(x);
					else return bad(`usage: /handsfree voice sample [<lang>] [<0-${NUM_VOICES - 1}>]`);
				}
				return { kind: "voiceSample", language, voice };
			}
			if (isSupported(first)) {
				if (rest.length === 1) return { kind: "voice", language: first, voice: undefined };
				if (rest.length > 2) return bad("usage: /handsfree voice <lang> <0-9>");
				const n = idOf(rest[1]);
				return Number.isInteger(n) && n >= 0 && n < NUM_VOICES ? { kind: "voice", language: first, voice: n } : bad(idMsg);
			}
			if (rest.length === 1 && Number.isInteger(idOf(first)) && idOf(first) < NUM_VOICES) return { kind: "voice", voice: idOf(first) };
			return bad(/^[a-z]{2}$/.test(first) ? `unknown language "${first}" (${SUPPORTED_LANGUAGES.join(", ")}); ${idMsg}` : idMsg);
		}
		case "tail": {
			const arg = rest[0]?.toLowerCase();
			if (arg === undefined) return { kind: "tail", ms: undefined };
			if (rest.length === 1 && arg === "headset") return { kind: "tail", ms: 0 };
			if (rest.length === 1 && arg === "speakers") return { kind: "tail", ms: DEFAULT_ECHO_TAIL_MS };
			const x = Number(arg);
			if (rest.length === 1 && /^\d+$/.test(arg) && x >= 0 && x <= 10_000) return { kind: "tail", ms: x };
			return { kind: "tail", ms: undefined, invalid: "tail must be 0-10000 ms, or headset (0) / speakers (400)" };
		}
		case "vad": {
			const arg = rest[0];
			if (arg === undefined) return { kind: "vad", ms: undefined };
			const x = Number(arg);
			if (rest.length === 1 && /^\d+$/.test(arg) && x >= 200 && x <= 3_000) return { kind: "vad", ms: x };
			return { kind: "vad", ms: undefined, invalid: "vad must be 200-3000 ms of end-of-utterance silence (default 500)" };
		}
		case "speed": {
			if (rest.length === 0) return { kind: "speed", speed: undefined };
			const x = rest.length === 1 && /^\d*\.?\d+$/.test(rest[0]!) ? Number(rest[0]) : NaN;
			if (x >= MIN_SPEED && x <= MAX_SPEED) return { kind: "speed", speed: x };
			return { kind: "speed", speed: undefined, invalid: `speed must be a number between ${MIN_SPEED} and ${MAX_SPEED}` };
		}
		case "provider": {
			const first = rest[0]?.toLowerCase();
			if (first === undefined) return { kind: "provider", language: undefined, provider: undefined };
			if (first === "voice") {
				const name = rest[1]?.toLowerCase();
				const v = rest[2];
				if (!name || rest.length > 3) return { kind: "provider", language: undefined, provider: undefined, invalid: "usage: /handsfree provider voice <provider> <voice id or name|auto>" };
				return { kind: "providerVoice", provider: name, voice: v === undefined ? undefined : /^\d+$/.test(v) ? Number(v) : v.toLowerCase() === "auto" ? "auto" : v };
			}
			if (!isSupported(first)) return { kind: "provider", language: undefined, provider: undefined, invalid: `language must be one of: ${SUPPORTED_LANGUAGES.join(", ")}` };
			if (rest.length === 1) return { kind: "provider", language: first, provider: undefined };
			if (rest.length > 2) return { kind: "provider", language: undefined, provider: undefined, invalid: "usage: /handsfree provider <lang> <name|auto>" };
			return { kind: "provider", language: first, provider: rest[1]!.toLowerCase() };
		}
		case "download": {
			const t = (rest[0] ?? "all").toLowerCase();
			if (rest.length <= 1 && (t === "tts" || t === "stt" || t === "all")) return { kind: "download", target: t };
			if (rest.length === 1 && (t === "fallbacks" || /^[a-z]+-[a-z]{2}$/.test(t))) return { kind: "download", target: "pack", pack: t };
			return { kind: "unknown", input: trimmed };
		}
		case "sim": // hidden dev command: drives the fake adapters
			return { kind: "sim", args: rest.join(" ") };
		default:
			return { kind: "unknown", input: trimmed };
	}
}

export const SAMPLE_TEXT: Readonly<Record<SupportedLanguage, string>> = {
	en: "Hello, this is how I sound. I can read your replies out loud.",
	fr: "Bonjour, voici ma voix. Je peux lire vos réponses à voix haute.",
	de: "Hallo, so klinge ich. Ich kann Ihre Antworten laut vorlesen.",
	ja: "こんにちは、これが私の声です。返信を声に出して読み上げます。",
};

/** "en 6, fr 2, de 6, ja 6" */
export function formatVoices(voices: Readonly<Record<string, number | string>>): string {
	return SUPPORTED_LANGUAGES.map((l) => `${l} ${voices[l]}`).join(", ");
}

/** Short one-line rendering of planned speech for status/dev notices. */
export function formatPlan(chunks: readonly SpeakChunk[]): string {
	if (chunks.length === 0) return "(nothing)";
	const text = chunks.map((x) => x.text).join(" | ");
	return `[${chunks[0]!.language}, ${chunks.length} chunk${chunks.length === 1 ? "" : "s"}] ${text.length > 160 ? `${text.slice(0, 157)}...` : text}`;
}

export function formatStatus(state: LoopState, adapter: string, lastPlan?: readonly SpeakChunk[], toggleKey?: string, extra: readonly string[] = []): string {
	const parts = [
		`handsfree: ${state.phase}`,
		`mode: ${state.mode}`,
		`send: ${state.autoSend ? "auto" : "paste"}`,
		`adapter: ${adapter}`,
	];
	if (toggleKey) parts.push(`key: ${toggleKey}`);
	parts.push(...extra);
	if (lastPlan) parts.push(`last plan: ${formatPlan(lastPlan)}`);
	if (state.error) parts.push(`last error: ${state.error}`);
	return parts.join(" | ");
}

export type SayCommand =
	| { kind: "stop" }
	/** `file` undefined = the last assistant reply. `play` is false for `--wav` alone (render to the file only). */
	| { kind: "read"; file: string | undefined; wav: string | undefined; play: boolean }
	| { kind: "invalid"; message: string };

export const SAY_USAGE = "Usage: /say [<file>] [--wav <out.wav> [--play]] | /say stop (no file = read the last reply in full; --wav alone renders to the file without playing)";

/** Whitespace-separated words; "double" or 'single' quotes keep spaces inside one word. */
export function splitWords(s: string): string[] {
	return [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

export function parseSay(args: string): SayCommand {
	const words = splitWords(args.trim());
	if (words.length === 1 && words[0]!.toLowerCase() === "stop") return { kind: "stop" };
	let file: string | undefined;
	let wav: string | undefined;
	let play: boolean | undefined;
	for (let i = 0; i < words.length; i++) {
		const w = words[i]!;
		if (w === "--wav") {
			const next = words[++i];
			if (next === undefined || next.startsWith("--")) return { kind: "invalid", message: "--wav needs a file path" };
			if (wav !== undefined) return { kind: "invalid", message: "--wav given twice" };
			wav = next;
		} else if (w === "--play") play = true;
		else if (w.startsWith("--")) return { kind: "invalid", message: `unknown option ${w}` };
		else if (file !== undefined) return { kind: "invalid", message: "more than one file (quote a path that contains spaces)" };
		else file = w;
	}
	if (play && wav === undefined) return { kind: "invalid", message: "--play only makes sense with --wav (plain /say plays)" };
	return { kind: "read", file, wav, play: wav === undefined ? true : play === true };
}
