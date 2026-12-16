/**
 * Explicit spoken confirmation for destructive answers. Pure.
 *
 * The phrase is `<confirm word> <action word>` ("confirm delete"), in any supported language and either
 * order. A bare "yes" never confirms; a negation, hedge or any unrelated word invalidates it.
 */
import type { PromptAnswer } from "../types.ts";
import { actionWord, groupsOfToken, sayLanguage, type DestructiveHit } from "./destructive.ts";
import { fold, tokenise } from "./lexicon.ts";

export interface Pending {
	/** What will be submitted once confirmed. */
	answer: PromptAnswer;
	/** Destructive groups the confirm phrase may name; empty = generic ("confirm" alone). */
	groups: string[];
	hits: DestructiveHit[];
	/** Spoken description of what was chosen (option labels). */
	picked: string;
	/** Clock time after which the confirmation no longer counts (timeouts deny). */
	expiresAt: number;
}

export type ConfirmResult = "confirmed" | "denied" | "cancel" | "wrong";

const CONFIRM_WORD = { en: "confirm", fr: "confirme", de: "bestätige", ja: "確認" } as const;

/** The phrase to speak/show, e.g. "confirm delete" / "confirme supprimer" / "削除 確認". */
export function confirmPhrase(groups: string[], language: string, customConfirm?: string): string {
	const l = sayLanguage(language);
	const word = l === "en" && customConfirm?.trim() ? customConfirm.trim() : CONFIRM_WORD[l];
	const g = groups[0];
	if (g === undefined) return word;
	const action = actionWord(g, language) ?? g;
	return l === "ja" ? `${action} ${word}` : `${word} ${action}`;
}

export function parseConfirm(utterance: string, pending: Pending, extra: readonly string[], customConfirm?: string): ConfirmResult {
	let text = utterance;
	const custom = customConfirm ? fold(customConfirm) : "";
	if (custom && custom !== "confirm") text = ` ${fold(utterance)} `.replace(` ${custom} `, " confirm ");
	const toks = tokenise(text);
	const has = (k: string): boolean => toks.some((t) => t.kind === k);
	const blockers = has("neg") || has("no") || has("cancel") || has("hedge") || has("or") || has("repeat");
	if (!has("confirm")) {
		if (has("cancel") && !has("neg") && !has("yes")) return "cancel";
		const others = toks.some((t) => t.kind === "unk" || t.kind === "num" || t.kind === "ord" || t.kind === "last");
		if ((has("no") || has("neg")) && !has("yes") && !has("cancel") && !has("hedge") && !others) return "denied";
		return "wrong";
	}
	if (blockers) return "wrong";
	const seen = new Set<string>();
	for (const t of toks) {
		if (t.kind === "num" || t.kind === "ord" || t.kind === "last" || t.kind === "all") return "wrong";
		if (t.kind !== "unk") continue;
		const gs = groupsOfToken(t.text, extra);
		if (gs.length === 0) return "wrong"; // unrelated word: not the phrase
		gs.forEach((g) => seen.add(g));
	}
	if (pending.groups.length === 0) return "confirmed";
	return pending.groups.some((g) => seen.has(g)) ? "confirmed" : "wrong";
}
