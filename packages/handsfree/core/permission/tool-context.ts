/**
 * Tool-call context for generic permission prompts (pure, no pi imports).
 *
 *  - `summarizeToolInput`  a short plain-language description of what a tool call will do (commands shortened,
 *    paths reduced to the file name, file contents never read out);
 *  - `classifyToolCall`    destructive by tool name / command / path vocabulary or the MCP `destructiveHint`;
 *  - `createToolCallTracker` remembers the tool calls of the current assistant turn so that a permission prompt
 *    (a `ctx.ui.confirm/select` opened by another extension's `tool_call` gate) can be tied to its call;
 *  - `describeGenericPrompt` captured `ctx.ui.*` call (+ optional tool call) -> `PromptDescriptor`.
 *
 * Why a tracker fed from `message_end` and not from `tool_call`: `tool_call` handlers run one after the other,
 * so a gate registered before ours is already blocked on its prompt when our handler would run. The assistant
 * `message_end` (which carries the tool calls) always fires earlier.
 */
import { classifyDestructive } from "../answer/destructive.ts";
import type { PromptDescriptor } from "../types.ts";

export interface ToolCall {
	id: string;
	name: string;
	input: unknown;
}

export interface ToolAnnotationsLike {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
}

const MAX_SUMMARY = 80;
const MAX_OPTIONS = 12;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const clip = (s: string, max: number): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

const baseName = (p: string): string => {
	const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
	return parts[parts.length - 1] || p;
};

/** Keys whose string values describe the target of a call (never file contents). */
const COMMAND_KEYS = ["command", "cmd", "script"];
const PATH_KEYS = ["path", "file_path", "filePath", "file", "target", "destination", "dest", "source"];
const URL_KEYS = ["url", "uri"];

const firstString = (o: Record<string, unknown>, keys: string[]): string | undefined => {
	for (const k of keys) {
		const v = o[k];
		if (typeof v === "string" && v.trim()) return v;
	}
	return undefined;
};

/** Shorten a shell command for speaking: long paths become their last segment, URLs their host. `reduced` = something was hidden. */
function shortCommand(cmd: string): { text: string; reduced: boolean } {
	let reduced = false;
	const words = cmd
		.trim()
		.split(/\s+/)
		.map((w) => {
			let out = w;
			if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) out = hostOf(w) ?? w;
			else if (w.includes("/")) out = baseName(w);
			if (out !== w) reduced = true;
			return out;
		});
	const joined = words.join(" ");
	const text = clip(joined, MAX_SUMMARY);
	return { text, reduced: reduced || text !== joined };
}

function hostOf(url: string): string | undefined {
	try {
		return new URL(url).host || undefined;
	} catch {
		return undefined;
	}
}

/**
 * "runs: git push --force origin main" / "file: app.ts" / "address: example.com" / "arguments: a, b"; "" when unknown.
 * `hidden` is true when the spoken text omits part of a command or address (clipped, path/URL abbreviated).
 */
export function describeToolInput(_name: string, input: unknown): { text: string; hidden: boolean } {
	if (!isRecord(input)) return { text: "", hidden: false };
	const cmd = firstString(input, COMMAND_KEYS);
	if (cmd) {
		const s = shortCommand(cmd);
		return { text: `runs: ${s.text}`, hidden: s.reduced };
	}
	const path = firstString(input, PATH_KEYS);
	if (path) return { text: `file: ${clip(baseName(path), MAX_SUMMARY)}`, hidden: false };
	const url = firstString(input, URL_KEYS);
	if (url) {
		const host = hostOf(url);
		return { text: `address: ${host ?? clip(url, MAX_SUMMARY)}`, hidden: host !== undefined ? url.trim() !== host : url.trim().length > MAX_SUMMARY };
	}
	const keys = Object.keys(input);
	return { text: keys.length ? `arguments: ${clip(keys.slice(0, 5).join(", "), MAX_SUMMARY)}` : "", hidden: false };
}

export const summarizeToolInput = (name: string, input: unknown): string => describeToolInput(name, input).text;

/** The text of a call that may decide destructiveness: name + command/path/url values (never contents). */
function targetText(call: Pick<ToolCall, "name" | "input">): string {
	const parts = [call.name.replace(/[_.-]+/g, " ")];
	if (isRecord(call.input)) {
		for (const k of [...COMMAND_KEYS, ...PATH_KEYS, ...URL_KEYS]) {
			const v = call.input[k];
			if (typeof v === "string") parts.push(v);
		}
	}
	return parts.join(" ");
}

export function classifyToolCall(
	call: Pick<ToolCall, "name" | "input">,
	annotations?: ToolAnnotationsLike,
	extraWords: readonly string[] = [],
): { destructive: boolean; reason?: "annotation" | "vocabulary" } {
	if (annotations?.destructiveHint === true && annotations.readOnlyHint !== true) return { destructive: true, reason: "annotation" };
	if (classifyDestructive(targetText(call), extraWords).length > 0) return { destructive: true, reason: "vocabulary" };
	return { destructive: false };
}

/** Tools approvable with a plain "yes": the allowlist of known read-only built-ins (everything else needs the confirm phrase). */
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** True only for an allowlisted read-only tool, or one whose MCP annotations say read-only and not destructive. */
export function isReadOnlyCall(call: Pick<ToolCall, "name">, annotations?: ToolAnnotationsLike): boolean {
	if (annotations?.destructiveHint === true) return false;
	return annotations?.readOnlyHint === true || READ_ONLY_TOOLS.has(call.name.toLowerCase());
}

// ------------------------------------------------------------------ tracker

export interface ToolCallTracker {
	note(call: ToolCall): void;
	end(id: string): void;
	clear(): void;
	/** The newest live call that the prompt text mentions (by tool name or input value), else undefined (no guessing). */
	match(title: string, message?: string): ToolCall | undefined;
}

const MAX_CALL_AGE_MS = 5 * 60_000;
const MAX_TRACKED = 32;

function inputStrings(input: unknown): string[] {
	if (!isRecord(input)) return [];
	const out: string[] = [];
	for (const k of [...COMMAND_KEYS, ...PATH_KEYS, ...URL_KEYS]) {
		const v = input[k];
		if (typeof v !== "string") continue;
		out.push(v.trim());
		if (PATH_KEYS.includes(k)) out.push(baseName(v));
	}
	return out.filter((s) => s.length >= 4);
}

export function createToolCallTracker(o: { now: () => number }): ToolCallTracker {
	let calls: { call: ToolCall; at: number }[] = [];
	return {
		note(call) {
			calls = calls.filter((c) => c.call.id !== call.id);
			calls.push({ call, at: o.now() });
			if (calls.length > MAX_TRACKED) calls.shift();
		},
		end(id) {
			calls = calls.filter((c) => c.call.id !== id);
		},
		clear() {
			calls = [];
		},
		match(title, message = "") {
			const hay = `${title} ${message}`.toLowerCase();
			const cutoff = o.now() - MAX_CALL_AGE_MS;
			for (let i = calls.length - 1; i >= 0; i--) {
				const { call, at } = calls[i]!;
				if (at < cutoff) continue;
				const name = call.name.toLowerCase();
				if (name.length >= 3 && hay.includes(name)) return call;
				if (inputStrings(call.input).some((s) => hay.includes(s.toLowerCase()))) return call;
			}
			return undefined;
		},
	};
}

// ------------------------------------------------------------------ prompt descriptor

/** What the `ctx.ui` wrapper captured for one blocking prompt. */
export type CapturedPrompt =
	| { kind: "confirm"; title: string; message: string }
	| { kind: "select"; title: string; options: string[] }
	| { kind: "input"; title: string; placeholder: string };

const SECRET = /pass(?:word|wort|phrase)|mot de passe|\bmdp\b|secret|token|api[\s_-]?key|credential|private key|clé|schlüssel|パスワード|暗証|秘密|トークン/i;

const sentence = (s: string): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t && !/[.!?:;。！？]$/.test(t) ? `${t}.` : t;
};

/**
 * Build the descriptor to read aloud. `undefined` = handsfree must not handle this prompt (nothing readable,
 * too many options, a secret to type, or a destructive free-text input): the keyboard flow stays untouched.
 */
export function describeGenericPrompt(
	c: CapturedPrompt,
	o: { id: string; call?: ToolCall; annotations?: ToolAnnotationsLike; extraWords?: readonly string[] },
): PromptDescriptor | undefined {
	const title = typeof c.title === "string" ? c.title.trim() : "";
	const detail = o.call ? describeToolInput(o.call.name, o.call.input) : undefined;
	const toolPart = (): string => {
		if (!o.call || !detail) return "";
		const hidden = detail.hidden ? " This is a long or abbreviated command; only part of it is read out." : "";
		return `${sentence(`Tool ${o.call.name}${detail.text ? `, ${detail.text}` : ""}`)}${hidden}`;
	};
	const callDestructive = o.call ? classifyToolCall(o.call, o.annotations, o.extraWords).destructive : false;
	// Fail closed: only a known read-only call (and a fully spoken one) is approvable with a plain yes.
	const readOnly = o.call ? isReadOnlyCall(o.call, o.annotations) && !detail?.hidden : false;
	const destructive = callDestructive || detail?.hidden || (c.kind === "confirm" ? !readOnly : o.call !== undefined && !readOnly) ? { destructive: true } : {};

	switch (c.kind) {
		case "confirm": {
			const message = typeof c.message === "string" ? c.message.trim() : "";
			if (!title && !message) return undefined;
			const text = [sentence(title), sentence(message), toolPart()].filter(Boolean).join(" ");
			return { id: o.id, kind: "permission", text, options: [], ...destructive };
		}
		case "select": {
			if (!Array.isArray(c.options) || c.options.length === 0 || c.options.length > MAX_OPTIONS) return undefined;
			if (!c.options.every((x) => typeof x === "string" && x.trim() !== "")) return undefined;
			if (!title) return undefined;
			const text = [sentence(title), toolPart()].filter(Boolean).join(" ");
			return { id: o.id, kind: "question", freeText: false, text, options: c.options.map((label) => ({ label })), ...destructive };
		}
		case "input": {
			if (!title) return undefined;
			const ph = typeof c.placeholder === "string" ? c.placeholder : "";
			if (SECRET.test(`${title} ${ph}`)) return undefined;
			if (classifyDestructive(`${title} ${ph}`).length > 0) return undefined;
			return { id: o.id, kind: "input", text: sentence(title), options: [] };
		}
	}
}
