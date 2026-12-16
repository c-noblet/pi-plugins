/**
 * Destructive-action classifier and confirm-phrase vocabulary (en/fr/de/ja). Pure.
 *
 * A text is destructive when it contains a word of a destructive group (delete, overwrite, force, reset,
 * discard, uninstall, kill) in any supported language, or a user-configured word. The spoken confirm
 * phrase is `<confirm word> <action word of the group>`, e.g. "confirm delete".
 */
import { fold, hasCjk } from "./lexicon.ts";

export interface DestructiveHit {
	/** Group id ("delete", ...) or the folded custom word. */
	group: string;
	/** The folded word/substring that matched. */
	word: string;
}

interface Group {
	id: string;
	/** Latin stems (folded); a token matches when it starts with a stem. */
	stems: string[];
	/** Latin words that must match exactly (too short to be stems). */
	exact?: string[];
	/** CJK substrings. */
	cjk: string[];
	/** Spoken action word per language. */
	say: Record<"en" | "fr" | "de" | "ja", string>;
}

const GROUPS: Group[] = [
	{
		id: "delete",
		stems: ["delet", "remov", "eras", "wipe", "purg", "destroy", "trash", "shred", "unlink", "truncat", "drop", "supprim", "effac", "detrui", "losch", "entfern", "vernicht", "zerstor"],
		exact: ["rm", "rmdir"],
		cjk: ["削除", "消去", "消す", "消し", "破壊"],
		say: { en: "delete", fr: "supprimer", de: "löschen", ja: "削除" },
	},
	{
		id: "overwrite",
		stems: ["overwr", "ecras", "uberschreib"],
		cjk: ["上書き"],
		say: { en: "overwrite", fr: "écraser", de: "überschreiben", ja: "上書き" },
	},
	{
		id: "force",
		stems: ["force", "forcing", "forcer", "forces", "erzwing"],
		cjk: ["強制"],
		say: { en: "force", fr: "forcer", de: "erzwingen", ja: "強制" },
	},
	{
		id: "reset",
		stems: ["reset", "reinitialis", "zurucksetz"],
		cjk: ["初期化", "リセット"],
		say: { en: "reset", fr: "réinitialiser", de: "zurücksetzen", ja: "リセット" },
	},
	{
		id: "discard",
		stems: ["discard", "abandonn", "verwerf"],
		cjk: ["破棄", "廃棄", "捨て"],
		say: { en: "discard", fr: "abandonner", de: "verwerfen", ja: "破棄" },
	},
	{
		id: "uninstall",
		stems: ["uninstall", "desinstall", "deinstall"],
		cjk: ["アンインストール"],
		say: { en: "uninstall", fr: "désinstaller", de: "deinstallieren", ja: "アンインストール" },
	},
	{
		id: "kill",
		stems: ["kill", "tuer", "toten"],
		cjk: ["強制終了"],
		say: { en: "kill", fr: "tuer", de: "töten", ja: "強制終了" },
	},
];

const RAW_PATTERNS: [RegExp, string][] = [
	[/\bpush\b[^\n]*\s-f\b/i, "force"],
	[/\s-[a-z]*r[a-z]*f\b|\s-[a-z]*f[a-z]*r\b/i, "delete"], // rm -rf / -fr
	[/\bgit\s+clean\b/i, "delete"],
	[/\bmkfs(?:\.\w+)?\b/i, "overwrite"],
	[/\bdd\b[^\n]*\bof=/i, "overwrite"],
];

export type SayLanguage = "en" | "fr" | "de" | "ja";
export const sayLanguage = (l: string): SayLanguage => (l === "fr" || l === "de" || l === "ja" ? l : "en");

/** The spoken word for a destructive group in a language (custom words are spoken as they were configured). */
export function actionWord(group: string, language: string): string | undefined {
	const g = GROUPS.find((x) => x.id === group);
	return g ? g.say[sayLanguage(language)] : undefined;
}

/** All destructive hits in `text`, without duplicates by group. */
export function classifyDestructive(text: string, extra: readonly string[] = []): DestructiveHit[] {
	const hits: DestructiveHit[] = [];
	const seen = new Set<string>();
	const push = (group: string, word: string): void => {
		if (!seen.has(group)) {
			seen.add(group);
			hits.push({ group, word });
		}
	};
	const folded = fold(text);
	const tokens = folded.split(" ").filter(Boolean).map((t) => t.replace(/'/g, ""));
	for (const g of GROUPS) {
		for (const t of tokens) {
			if (g.exact?.includes(t)) push(g.id, t);
			else if (!hasCjk(t)) {
				const stem = g.stems.find((s) => t.startsWith(s));
				if (stem) push(g.id, t);
			}
		}
		const cjk = g.cjk.find((c) => folded.includes(c));
		if (cjk) push(g.id, cjk);
	}
	for (const [re, group] of RAW_PATTERNS) if (re.test(text)) push(group, "flag");
	for (const w of extra) {
		const fw = fold(w).replace(/'/g, "");
		if (!fw) continue;
		const builtin = GROUPS.some((g) => g.stems.some((s) => fw.startsWith(s)) || g.exact?.includes(fw) || g.cjk.includes(fw));
		if (builtin) continue; // the built-in group already reports it
		const match = hasCjk(fw) ? folded.includes(fw) : tokens.some((t) => t === fw || (fw.length >= 3 && t.startsWith(fw)));
		if (match) push(fw, fw);
	}
	return hits;
}

export const isDestructive = (text: string, extra: readonly string[] = []): boolean => classifyDestructive(text, extra).length > 0;

/** Group ids for a token of an utterance (confirm-phrase parsing). */
export function groupsOfToken(token: string, extra: readonly string[] = []): string[] {
	return classifyDestructive(token, extra).map((h) => h.group);
}

export const KNOWN_GROUPS = GROUPS.map((g) => g.id);
