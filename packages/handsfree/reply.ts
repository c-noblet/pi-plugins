import { extractSpokenLine } from "./core/speech/spoken-line.ts";

/** Extracts the spoken-candidate text of the last assistant message from pi's agent_end messages. */
export function lastAssistantText(messages: readonly unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; content?: unknown } | undefined;
		if (m?.role !== "assistant") continue;
		if (typeof m.content === "string") return m.content.trim() || undefined;
		if (Array.isArray(m.content)) {
			const text = m.content
				.filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
				.map((p) => p.text)
				.join("\n")
				.trim();
			return text || undefined;
		}
		return undefined;
	}
	return undefined;
}

export interface SpokenStrip<M> {
	/** The message without `<spoken>` blocks (same object when nothing changed). */
	message: M;
	changed: boolean;
	/** Spoken line carried by this assistant message, if any. */
	line: string | undefined;
}

/** Removes the model-written `<spoken>` block from an assistant message's text parts and returns its line. */
export function stripSpokenFromMessage<M extends { role?: string; content?: unknown }>(message: M): SpokenStrip<M> {
	if (message.role !== "assistant") return { message, changed: false, line: undefined };
	if (typeof message.content === "string") {
		const r = extractSpokenLine(message.content);
		return r.text === message.content ? { message, changed: false, line: r.line } : { message: { ...message, content: r.text }, changed: true, line: r.line };
	}
	if (!Array.isArray(message.content)) return { message, changed: false, line: undefined };
	let line: string | undefined;
	let changed = false;
	const content = message.content.map((part: { type?: string; text?: unknown }) => {
		if (part?.type !== "text" || typeof part.text !== "string") return part;
		const r = extractSpokenLine(part.text);
		if (r.line !== undefined) line = r.line;
		if (r.text === part.text) return part;
		changed = true;
		return { ...part, text: r.text };
	});
	return changed ? { message: { ...message, content }, changed, line } : { message, changed, line };
}
