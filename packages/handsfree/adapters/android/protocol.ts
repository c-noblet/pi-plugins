/**
 * handsfree-bridge/1: the JSON-lines protocol between pi (the extension, a child of the companion app) and the
 * companion app process, which owns the mic, the VAD/STT, the TTS and the audio output. One JSON object per line
 * (UTF-8, `\n`-terminated) with a `t` discriminator; unknown `t` values and unknown fields are ignored so
 * either side can grow without a version bump. No audio ever crosses the bridge, only text and control.
 *
 * Transport: a Unix-domain socket created by the app, pi connects. See README "Android bridge".
 */
import type { Language, PromptDescriptor, SpeakChunk } from "../../core/types.ts";

export const PROTOCOL = "handsfree-bridge/1";
/** A line longer than this is a protocol violation (the connection is dropped). */
export const MAX_LINE_BYTES = 1 << 20;

/** Env vars the companion app sets in pi's spawn environment. */
export const ENV_SOCKET = "HANDSFREE_BRIDGE_SOCKET";
export const ENV_TOKEN = "HANDSFREE_BRIDGE_TOKEN";

// ------------------------------------------------------------ handshake

/** pi -> app, first line on every connection. */
export interface Hello {
	t: "hello";
	proto: string;
	token: string;
}
/** app -> pi: accepted. */
export interface Welcome {
	t: "welcome";
	proto: string;
	/** Free text, e.g. the app version (diagnostics). */
	app?: string;
}
/** app -> pi: rejected (bad/missing token, unsupported protocol); the app closes the connection after it. */
export interface Refused {
	t: "refused";
	reason: string;
}

// ------------------------------------------------------------ pi -> app

export interface WireSpeakChunk {
	text: string;
	language: Language;
	voice?: number;
	pauseAfterMs?: number;
}

export interface WirePrompt {
	id: string;
	kind: PromptDescriptor["kind"];
	text: string;
	options: string[];
	multiSelect?: boolean;
	destructive?: boolean;
}

export type ToApp =
	| { t: "listen-start" }
	| { t: "listen-stop" }
	| { t: "listen-cancel" }
	| { t: "speak"; id: number; chunks: WireSpeakChunk[] }
	| { t: "speak-cancel" }
	/** A pi prompt is open (`prompt` present) or gone (`prompt` absent). Resent after a reconnect. */
	| { t: "prompt-state"; open: boolean; prompt?: WirePrompt }
	/** The voice loop phase (idle, listening, ...), for the app's mic button and notification. Resent after a reconnect. */
	| { t: "status"; phase: string; detail?: string };

// ------------------------------------------------------------ app -> pi

export type FromApp =
	| { t: "ptt-toggle" }
	| { t: "ptt-cancel" }
	| { t: "level"; level: number }
	| { t: "utterance-end" }
	| { t: "transcript"; text: string; language: Language; confidence: number }
	| { t: "listen-error"; message: string }
	| { t: "speak-started"; id: number }
	/** `index` = chunk index just synthesized (ack of progress). */
	| { t: "speak-progress"; id: number; index: number }
	| { t: "speak-finished"; id: number }
	| { t: "speak-error"; id: number; message: string }
	/** Anything that is neither a listen nor a speak failure (shown once, no state change). */
	| { t: "error"; message: string };

export function toWireChunks(chunks: SpeakChunk[]): WireSpeakChunk[] {
	return chunks.map((c) => {
		const w: WireSpeakChunk = { text: c.text, language: c.language };
		if (c.voice !== undefined) w.voice = c.voice;
		if (c.pauseAfterMs !== undefined) w.pauseAfterMs = c.pauseAfterMs;
		return w;
	});
}

export function toWirePrompt(p: PromptDescriptor): WirePrompt {
	const w: WirePrompt = { id: p.id, kind: p.kind, text: p.text, options: p.options.map((o) => o.label) };
	if (p.multiSelect) w.multiSelect = true;
	if (p.destructive || p.options.some((o) => o.destructive)) w.destructive = true;
	return w;
}

// ------------------------------------------------------------ parsing (defensive: the peer is another process)

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

export function parseLine(line: string): Record<string, unknown> | undefined {
	try {
		const v: unknown = JSON.parse(line);
		return isObj(v) && isStr(v.t) ? v : undefined;
	} catch {
		return undefined;
	}
}

/** Validates an app message; undefined = unknown `t` or malformed (ignored by the caller, counted as a bad line). */
export function parseFromApp(o: Record<string, unknown>): FromApp | undefined {
	switch (o.t) {
		case "ptt-toggle":
		case "ptt-cancel":
		case "utterance-end":
			return { t: o.t };
		case "level":
			return isNum(o.level) ? { t: "level", level: Math.min(1, Math.max(0, o.level)) } : undefined;
		case "transcript":
			if (!isStr(o.text)) return undefined;
			return {
				t: "transcript",
				text: o.text,
				language: isStr(o.language) && o.language ? o.language : "en",
				confidence: isNum(o.confidence) ? Math.min(1, Math.max(0, o.confidence)) : 0,
			};
		case "listen-error":
		case "error":
			return { t: o.t, message: isStr(o.message) && o.message ? o.message : "unknown error" };
		case "speak-started":
		case "speak-finished":
			return isId(o.id) ? { t: o.t, id: o.id } : undefined;
		case "speak-progress":
			return isId(o.id) && isId(o.index) ? { t: "speak-progress", id: o.id, index: o.index } : undefined;
		case "speak-error":
			return isId(o.id) ? { t: "speak-error", id: o.id, message: isStr(o.message) && o.message ? o.message : "unknown error" } : undefined;
		default:
			return undefined;
	}
}

export type HandshakeReply = Welcome | Refused;

export function parseHandshakeReply(o: Record<string, unknown>): HandshakeReply | undefined {
	if (o.t === "welcome") return { t: "welcome", proto: isStr(o.proto) ? o.proto : "", app: isStr(o.app) ? o.app : undefined };
	if (o.t === "refused") return { t: "refused", reason: isStr(o.reason) && o.reason ? o.reason : "refused" };
	return undefined;
}

export function parseHello(o: Record<string, unknown>): Hello | undefined {
	return o.t === "hello" ? { t: "hello", proto: isStr(o.proto) ? o.proto : "", token: isStr(o.token) ? o.token : "" } : undefined;
}

export const encode = (msg: object): string => `${JSON.stringify(msg)}\n`;

/** Splits a byte stream into lines (UTF-8 safe across chunk boundaries); overflow past MAX_LINE_BYTES is reported once. */
export function createLineSplitter(onLine: (line: string) => void, onOverflow: () => void): { push(chunk: Uint8Array): void } {
	let buf = Buffer.alloc(0);
	let dead = false;
	return {
		push(chunk) {
			if (dead) return;
			buf = Buffer.concat([buf, chunk]);
			for (;;) {
				const nl = buf.indexOf(0x0a);
				if (nl < 0) break;
				const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
				buf = buf.subarray(nl + 1);
				if (line.length > 0) onLine(line);
			}
			if (buf.length > MAX_LINE_BYTES) {
				dead = true;
				buf = Buffer.alloc(0);
				onOverflow();
			}
		},
	};
}
