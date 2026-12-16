/**
 * Prompt describer: turns a prompt (question, options) into speakable chunks in en/fr/de/ja. Pure.
 * Also speaks the re-ask preamble ("I wasn't sure: did you mean A or B?") and the destructive-confirm request.
 */
import type { PromptDescriptor, SpeakChunk } from "../types.ts";
import { splitText, toSpeakChunks } from "../speech/chunker.ts";
import { sayLanguage, type SayLanguage } from "./destructive.ts";

export type Note =
	| { kind: "unrecognized" }
	| { kind: "ambiguous"; candidates: number[] }
	| { kind: "confirm-wrong" }
	| { kind: "confirm-expired" }
	| { kind: "declined" };

export interface DescribeInput {
	prompt: PromptDescriptor;
	language: string;
	/** Why we are asking again (absent on the first read). */
	note?: Note;
	/** Present when an explicit confirmation is required: what was chosen and the phrase to say. */
	confirm?: { picked: string; phrase: string };
}

const MAX_PROMPT_CHARS = 220;
const MAX_LABEL_CHARS = 90;

interface Strings {
	option: (n: number, label: string) => string;
	yesNo: string;
	pick: string;
	multi: string;
	freeText: string;
	dictate: string;
	moreOnScreen: string;
	unrecognized: string;
	ambiguous: (labels: string[]) => string;
	confirmWrong: string;
	confirmExpired: string;
	declined: string;
	confirm: (picked: string, phrase: string) => string;
}

const STR: Record<SayLanguage, Strings> = {
	en: {
		option: (n, l) => `Option ${n}: ${l}.`,
		yesNo: "Say yes or no.",
		pick: "Say the number or the name of an option.",
		multi: "You can pick several, like one and three.",
		freeText: "Or say something else, then your answer.",
		dictate: "Say your answer, or say cancel.",
		moreOnScreen: "The rest is on screen.",
		unrecognized: "Sorry, I didn't get that.",
		ambiguous: (ls) => `I wasn't sure. Did you mean ${ls.join(", or ")}?`,
		confirmWrong: "That was not the confirmation.",
		confirmExpired: "The confirmation timed out. Nothing was done.",
		declined: "Okay, not doing that.",
		confirm: (p, ph) => `${p ? `You chose: ${p}. ` : ""}This is destructive and cannot be undone. To go ahead, say: ${ph}. Say no to cancel.`,
	},
	fr: {
		option: (n, l) => `Option ${n} : ${l}.`,
		yesNo: "Dites oui ou non.",
		pick: "Dites le numéro ou le nom d'une option.",
		multi: "Vous pouvez en choisir plusieurs, comme un et trois.",
		freeText: "Ou dites autre chose, puis votre réponse.",
		dictate: "Dites votre réponse, ou dites annuler.",
		moreOnScreen: "Le reste est à l'écran.",
		unrecognized: "Désolé, je n'ai pas compris.",
		ambiguous: (ls) => `Je n'étais pas sûr. Vouliez-vous dire ${ls.join(", ou ")} ?`,
		confirmWrong: "Ce n'était pas la confirmation.",
		confirmExpired: "La confirmation a expiré. Rien n'a été fait.",
		declined: "D'accord, je ne le fais pas.",
		confirm: (p, ph) => `${p ? `Vous avez choisi : ${p}. ` : ""}C'est destructif et irréversible. Pour continuer, dites : ${ph}. Dites non pour annuler.`,
	},
	de: {
		option: (n, l) => `Option ${n}: ${l}.`,
		yesNo: "Sagen Sie ja oder nein.",
		pick: "Sagen Sie die Nummer oder den Namen einer Option.",
		multi: "Sie können mehrere wählen, zum Beispiel eins und drei.",
		freeText: "Oder sagen Sie etwas anderes, dann Ihre Antwort.",
		dictate: "Sagen Sie Ihre Antwort, oder sagen Sie abbrechen.",
		moreOnScreen: "Der Rest steht auf dem Bildschirm.",
		unrecognized: "Entschuldigung, das habe ich nicht verstanden.",
		ambiguous: (ls) => `Ich war nicht sicher. Meinten Sie ${ls.join(", oder ")}?`,
		confirmWrong: "Das war nicht die Bestätigung.",
		confirmExpired: "Die Bestätigung ist abgelaufen. Es wurde nichts getan.",
		declined: "Okay, ich mache das nicht.",
		confirm: (p, ph) => `${p ? `Sie haben gewählt: ${p}. ` : ""}Das ist destruktiv und nicht umkehrbar. Zum Fortfahren sagen Sie: ${ph}. Sagen Sie nein zum Abbrechen.`,
	},
	ja: {
		option: (n, l) => `${n}番、${l}。`,
		yesNo: "はい、かいいえで答えてください。",
		pick: "番号か選択肢の名前を言ってください。",
		multi: "複数選ぶときは、一と三のように言ってください。",
		freeText: "それ以外の場合は、その他、と言ってから答えてください。",
		dictate: "答えを言ってください。やめるときは、キャンセル、と言ってください。",
		moreOnScreen: "残りは画面に表示されています。",
		unrecognized: "すみません、聞き取れませんでした。",
		ambiguous: (ls) => `はっきりしませんでした。${ls.join("、それとも")}ですか。`,
		confirmWrong: "確認の言葉ではありませんでした。",
		confirmExpired: "確認がタイムアウトしました。何も実行していません。",
		declined: "わかりました。実行しません。",
		confirm: (p, ph) => `${p ? `選択：${p}。` : ""}取り消しできない操作です。続けるには、${ph}、と言ってください。やめるには、いいえ、と言ってください。`,
	},
};

const clip = (s: string, max: number): string => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

export function describePrompt(input: DescribeInput): SpeakChunk[] {
	const { prompt, note, confirm } = input;
	const l = sayLanguage(input.language);
	const s = STR[l];
	const label = (i: number): string => clip(prompt.options[i]?.label ?? "", MAX_LABEL_CHARS);
	const parts: string[] = [];

	if (confirm) {
		if (note?.kind === "confirm-wrong") parts.push(s.confirmWrong);
		parts.push(s.confirm(confirm.picked, confirm.phrase));
		return toChunks(parts, l);
	}

	if (note) {
		switch (note.kind) {
			case "unrecognized":
				parts.push(s.unrecognized);
				break;
			case "ambiguous":
				parts.push(note.candidates.length >= 2 ? s.ambiguous(note.candidates.map(label)) : s.unrecognized);
				break;
			case "confirm-wrong":
				parts.push(s.confirmWrong);
				break;
			case "confirm-expired":
				parts.push(s.confirmExpired);
				break;
			case "declined":
				parts.push(s.declined);
				break;
		}
	}
	const q = prompt.text.replace(/\s+/g, " ").trim();
	if (q) parts.push(q.length > MAX_PROMPT_CHARS ? `${clip(q, MAX_PROMPT_CHARS)} ${s.moreOnScreen}` : q);
	prompt.options.forEach((_, i) => parts.push(s.option(i + 1, label(i))));
	if (prompt.kind === "input") parts.push(s.dictate);
	else if (prompt.options.length === 0) parts.push(s.yesNo);
	else {
		parts.push(s.pick);
		if (prompt.multiSelect) parts.push(s.multi);
		if (prompt.kind === "question" && prompt.freeText !== false) parts.push(s.freeText);
	}
	return toChunks(parts, l);
}

function toChunks(parts: string[], language: SayLanguage): SpeakChunk[] {
	return toSpeakChunks(parts.flatMap((p) => splitText(p, language)), language);
}
