/**
 * Pure text cleaner: assistant reply (markdown) -> speakable prose.
 * Removes code (fenced, indented, inline), tables, diffs, shell/tool output, paths, URLs,
 * markdown markup and emoji. Counts removed code lines for the "and N more lines" elision.
 */

export interface CleanedReply {
	/** Paragraphs separated by a blank line; empty string when nothing speakable is left. */
	prose: string;
	/** Lines of fenced/indented code that were dropped. */
	codeLines: number;
}

const FENCE = /^\s*(```|~~~)/;
const TABLE_ROW = /^\s*\|.*\|?\s*$/;
const TABLE_SEP = /^\s*:?-{2,}:?(\s*\|\s*:?-{2,}:?)+\s*$/;
const DIFF_START = /^(diff --git |@@ .* @@|index [0-9a-f]{6,}\.\.[0-9a-f]+|--- a\/|\+\+\+ b\/)/;
const DIFF_BODY = /^[+\- ]/;
const SHELL_LINE = /^\s*\$ \S/;
const INDENTED = /^( {4}|\t)\S/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

const URL_RE = /\b(?:https?|ftp|file):\/\/\S+|\bwww\.\S+/gi;
const WIN_PATH = /\b[A-Za-z]:\\[^\s"'<>|]+/g;
const UNIX_PATH = /(?<![\w)\]])(?:~|\.{1,2})?(?:\/[\w.@+-]+)+\/?/g;
// Relative paths need 2+ slashes or a file extension, so prose like "and/or" survives.
const REL_PATH = /\b[\w.@+-]+(?:\/[\w.@+-]+){2,}\/?|\b[\w.@+-]+(?:\/[\w.@+-]+)*\/[\w@+-]+\.\w+\b/g;
const FILE_NAME = /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|kt|java|go|sh|toml|ya?ml|html|css|txt|lock|xml|gradle|c|h|cpp)\b/gi;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0F\u20E3]/gu;

function dropBlocks(lines: string[]): { kept: string[]; codeLines: number } {
	const kept: string[] = [];
	let codeLines = 0;
	let inFence = false;
	let inDiff = false;
	let inShell = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (FENCE.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) {
			codeLines++;
			continue;
		}
		if (inDiff) {
			if (line.trim() !== "" && (DIFF_BODY.test(line) || DIFF_START.test(line))) continue;
			inDiff = false;
		}
		if (DIFF_START.test(line)) {
			inDiff = true;
			continue;
		}
		if (inShell) {
			if (line.trim() !== "") continue; // command output runs until a blank line
			inShell = false;
		}
		if (SHELL_LINE.test(line)) {
			inShell = true;
			continue;
		}
		if (TABLE_SEP.test(line) || (TABLE_ROW.test(line) && line.trim().startsWith("|"))) continue;
		if (INDENTED.test(line) && !/^\s*([-*+]|\d+[.)])\s/.test(line)) {
			codeLines++;
			continue;
		}
		kept.push(line);
	}
	return { kept, codeLines };
}

function cleanLine(raw: string): string {
	let s = raw;
	if (RULE.test(s)) return "";
	const heading = /^\s{0,3}#{1,6}\s+/.test(s);
	const listItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(s);
	s = s
		.replace(/^\s{0,3}#{1,6}\s+/, "")
		.replace(/^\s*>+\s?/, "")
		.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<\/?[A-Za-z][^>]*>/g, "")
		.replace(/`[^`]*`/g, "")
		.replace(URL_RE, "")
		.replace(WIN_PATH, "")
		.replace(UNIX_PATH, "")
		.replace(REL_PATH, "")
		.replace(FILE_NAME, "")
		.replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
		.replace(/(?<![\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, "$1")
		.replace(EMOJI, "")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
	if (s && (heading || listItem) && !/[.!?。！？:：…]$/.test(s)) s += ".";
	return s;
}

export function cleanReply(markdown: string): CleanedReply {
	const { kept, codeLines } = dropBlocks(markdown.replace(/\r\n?/g, "\n").split("\n"));
	// Cleaning a line can leave only punctuation/whitespace (e.g. a line that was just a path).
	const lines = kept.map(cleanLine).map((l) => (/^[\s.,;:!?()[\]{}'"-]*$/.test(l) ? "" : l));
	const paragraphs: string[] = [];
	let cur: string[] = [];
	const flush = (): void => {
		if (cur.length) paragraphs.push(cur.join(" "));
		cur = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i]!;
		if (l === "") {
			flush();
			continue;
		}
		// Headings and list items are their own paragraph so each ends in a sentence boundary.
		const isBlock = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(kept[i]!);
		if (isBlock) flush();
		cur.push(l);
		if (isBlock) flush();
	}
	flush();
	return { prose: paragraphs.join("\n\n").trim(), codeLines };
}
