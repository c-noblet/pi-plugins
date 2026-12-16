/**
 * Spoken-answer lexicon (en/fr/de/ja) and tokeniser. Pure, Android-safe.
 *
 * One merged table serves all four languages: Whisper often mislabels the language of one-word
 * answers ("oui" detected as "en"), and the words do not collide in meaning ("ja" is "yes" in both
 * German and romanised Japanese). A collision with a different meaning throws at module load, so the
 * test-suite catches it.
 */

export type TokKind =
	| "yes"
	| "no" // interjection: no / non / nein / いいえ
	| "neg" // negator: don't / not / nicht / pas / ない
	| "cancel"
	| "num"
	| "ord"
	| "last"
	| "all"
	| "and"
	| "or"
	| "hedge"
	| "repeat"
	| "confirm"
	| "filler"
	| "unk";

export interface Tok {
	kind: TokKind;
	/** Folded text of the token. */
	text: string;
	/** num / ord: 1-based value (99 = "some number beyond any option list", e.g. twenty). */
	value?: number;
	/** num only: "article" (one/un/ein: also an article) or "homophone" (to/too/for: Whisper mishearings). */
	weak?: "article" | "homophone";
}

/** Folds text for matching: NFKC, lower case, Latin diacritics and punctuation removed (kana marks kept). */
export function fold(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[’‘`´]/g, "'")
		.replace(/ß/g, "ss")
		.toLowerCase()
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "") // Latin combining marks only; dakuten (U+3099) must survive
		.normalize("NFC")
		.replace(/[^\p{L}\p{N}\p{M}']+/gu, " ")
		.replace(/(^|\s)'+|'+(?=\s|$)/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

const CJK_RUN = /([぀-ヿ㐀-鿿･-ﾟ]+)/u;
export const hasCjk = (s: string): boolean => CJK_RUN.test(s);

interface Entry {
	kind: TokKind;
	value?: number;
	weak?: "article" | "homophone";
}

const table = new Map<string, Entry>();
let maxCjkKey = 1;

function add(kind: TokKind, phrases: string[], value?: number, weak?: Entry["weak"]): void {
	for (const p of phrases) {
		const key = fold(p);
		if (!key) continue;
		const prev = table.get(key);
		if (prev && (prev.kind !== kind || prev.value !== value || prev.weak !== weak)) {
			throw new Error(`lexicon collision on "${key}": ${prev.kind} vs ${kind}`);
		}
		table.set(key, { kind, value, weak });
		if (hasCjk(key)) maxCjkKey = Math.max(maxCjkKey, key.length);
	}
}

// ------------------------------------------------------------------ yes / no / cancel
add("yes", [
	"yes", "yeah", "yep", "yup", "sure", "sure thing", "ok", "okay", "correct", "affirmative", "absolutely", "definitely",
	"go ahead", "do it", "proceed", "approve", "allow", "accept", "of course", "sounds good", "that's right", "thats right",
	"oui", "ouais", "ouaip", "d'accord", "bien sur", "exactement", "vas y", "allez y", "c'est bon", "parfait", "volontiers",
	"ja", "jawohl", "jep", "jo", "klar", "genau", "gerne", "mach das", "in ordnung", "richtig", "naturlich", "einverstanden",
	"はい", "ええ", "うん", "もちろん", "勿論", "そうです", "そう", "オーケー", "オッケー", "了解", "りょうかい", "いいですよ", "いいよ", "承認", "許可", "お願いします", "お願い",
]);
add("no", [
	"no", "nope", "nah", "negative", "no way", "deny", "reject", "decline", "refuse", "no thanks", "no thank you", "not really",
	"non", "nan", "pas du tout", "surtout pas", "refuser", "non merci",
	"nein", "nee", "no", "auf keinen fall", "ablehnen", "lieber nicht",
	"いいえ", "いえ", "いや", "ダメ", "だめ", "違う", "違います", "ちがう", "ノー", "拒否", "嫌",
]);
add("neg", [
	"don't", "dont", "do not", "not", "never", "won't", "wont", "shouldn't", "don't do it", "don't do that", "do not do it",
	"jamais", "pas",
	"nicht", "nie", "niemals", "kein", "keine",
	"ない", "しない", "しないで", "やらない", "いらない",
]);
add("cancel", [
	"cancel", "abort", "never mind", "nevermind", "stop", "quit", "exit", "forget it", "leave it",
	"annule", "annuler", "laisse tomber", "tant pis", "arrete", "arreter", "oublie",
	"abbrechen", "abbruch", "stopp", "vergiss es", "lass es",
	"キャンセル", "やめる", "やめて", "やめます", "中止", "取り消し", "取消", "ストップ",
]);

// ------------------------------------------------------------------ hedges, repeat requests, lists
add("hedge", [
	"but", "however", "though", "actually", "wait", "hold on", "maybe", "perhaps", "not sure", "i think", "i guess", "unless",
	"except", "only", "depends", "if", "what if",
	"mais", "attends", "attendez", "peut etre", "je pense", "sauf", "seulement", "uniquement",
	"aber", "warte", "moment", "vielleicht", "ich glaube", "ausser", "nur", "allerdings", "eigentlich",
	"でも", "けど", "けれど", "ただし", "但し", "ですが", "たぶん", "多分", "待って", "ちょっと待って", "やっぱり", "ただ",
]);
add("repeat", [
	"repeat", "say that again", "say again", "again", "what", "sorry", "pardon", "come again", "what was that", "what are the options",
	"read the options", "options",
	"repete", "repetez", "encore", "quoi", "comment", "quelles sont les options",
	"wiederholen", "wiederhole", "nochmal", "noch mal", "wie bitte", "was", "wie", "entschuldigung",
	"もう一度", "もう一回", "もういちど", "繰り返して", "えっ", "何", "なに",
]);
add("and", ["and", "et", "und", "plus", "と", "および", "それと", "as well as"]);
add("or", ["or", "ou", "oder", "または", "either"]);
add("all", ["all", "all of them", "both", "tout", "tous", "toutes", "tous les deux", "alle", "beide", "全部", "すべて", "全て", "両方"]);

// ------------------------------------------------------------------ confirmation words (confirm-phrase parsing only)
add("confirm", [
	"confirm", "confirmed", "confirms", "confirming", "confirmation", "i confirm",
	"confirme", "confirmer", "confirmez", "je confirme",
	"bestatige", "bestatigen", "bestatigt", "ich bestatige",
	"確認", "確定", "確認します", "確認する", "実行",
]);

// ------------------------------------------------------------------ numbers
const EN_CARD = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const FR_CARD = ["un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix"];
const DE_CARD = ["eins", "zwei", "drei", "vier", "funf", "sechs", "sieben", "acht", "neun", "zehn"];
const JA_KANJI = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
const JA_KANA = [
	["いち", "ひとつ", "一つ"], ["に", "ふたつ", "二つ"], ["さん", "みっつ", "三つ"], ["よん", "よっつ", "四つ"], ["ご", "いつつ", "五つ"],
	["ろく", "むっつ", "六つ"], ["なな", "しち", "ななつ", "七つ"], ["はち", "やっつ", "八つ"], ["きゅう", "ここのつ", "九つ"], ["じゅう", "とお"],
];
for (let i = 0; i < 10; i++) {
	const v = i + 1;
	// "one"/"un" double as articles; "ein"/"une"/"eine" below.
	if (i > 0) add("num", [EN_CARD[i]!, FR_CARD[i]!], v);
	add("num", [DE_CARD[i]!, JA_KANJI[i]!, String(v), ...JA_KANA[i]!], v);
}
add("num", ["one", "un", "une", "ein", "eine"], 1, "article");
add("num", ["won"], 1);
add("num", ["zwo"], 2);
add("num", ["to", "too"], 2, "homophone");
add("num", ["for"], 4, "homophone");
add("num", ["ate"], 8, "homophone");
// Numbers beyond any plausible option list: they exist only so that "twenty one" is never read as "one".
add("num", [
	"eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty",
	"fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand",
	"onze", "douze", "treize", "quatorze", "quinze", "seize", "vingt", "trente", "quarante", "cinquante", "soixante", "cent", "mille",
	"elf", "zwolf", "dreizehn", "vierzehn", "funfzehn", "sechzehn", "siebzehn", "achtzehn", "neunzehn", "zwanzig", "dreissig", "hundert", "tausend",
	"十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十", "三十", "四十", "五十", "百", "千",
], 99);

const ORD_EN = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const ORD_FR = ["premier", "deuxieme", "troisieme", "quatrieme", "cinquieme", "sixieme", "septieme", "huitieme", "neuvieme", "dixieme"];
const ORD_DE = ["erste", "zweite", "dritte", "vierte", "funfte", "sechste", "siebte", "achte", "neunte", "zehnte"];
for (let i = 0; i < 10; i++) {
	add("ord", [ORD_EN[i]!, ORD_FR[i]!, ORD_DE[i]!, ...["n", "r", "s"].map((x) => ORD_DE[i]! + x)], i + 1);
}
add("ord", ["premiere", "最初"], 1);
add("ord", ["seconde"], 2);
add("last", ["last", "dernier", "derniere", "letzte", "letzten", "letzter", "letztes", "最後"]);

// ------------------------------------------------------------------ fillers (ignored when they carry no meaning)
add("filler", [
	"please", "the", "a", "an", "option", "number", "choice", "answer", "choose", "pick", "select", "take", "go with", "i'll", "i will", "i want",
	"i would like", "i'd like", "let's", "lets", "um", "uh", "hmm", "er", "well", "so", "then", "just", "that", "this", "it", "do", "ne", "n",
	"thanks", "thank you", "go", "with", "i", "my", "answer is", "it's", "its", "is", "be", "me", "for me", "now",
	"s'il vous plait", "s'il te plait", "il vous plait", "il te plait", "svp", "euh", "bon", "alors", "je", "prends", "prend", "choisis", "veux", "voudrais", "numero",
	"le", "la", "les", "l", "d", "j", "m", "t", "s", "c", "qu", "celle", "celui", "fais", "faire", "fait", "ca", "merci", "donc", "ben",
	"bitte", "nummer", "ich", "nehme", "nehm", "nimm", "die", "der", "das", "den", "mal", "also", "ah", "ahm", "ahem", "wahle", "danke", "dann", "eh",
	"ください", "です", "で", "を", "は", "が", "お", "ね", "よ", "番", "番目", "つ目", "目", "個", "えっと", "あの", "じゃあ", "では", "で結構です", "の",
]);

// ------------------------------------------------------------------ tokeniser

const ELISION = new Set(["l", "d", "j", "m", "t", "s", "c", "qu", "n"]);
const ORD_SUFFIX = /^(\d+)(st|nd|rd|th|er|ere|e|eme|ieme)$/;

function lookup(piece: string): Tok | undefined {
	const e = table.get(piece);
	if (e) return { kind: e.kind, text: piece, value: e.value, weak: e.weak };
	if (/^\d{1,4}$/.test(piece)) return { kind: "num", text: piece, value: Number(piece) };
	const m = ORD_SUFFIX.exec(piece);
	if (m) return { kind: "ord", text: piece, value: Number(m[1]) };
	return undefined;
}

function segmentCjk(run: string): Tok[] {
	const out: Tok[] = [];
	let unk = "";
	const flush = (): void => {
		if (unk) out.push({ kind: "unk", text: unk });
		unk = "";
	};
	for (let i = 0; i < run.length; ) {
		let hit: Tok | undefined;
		let len = 0;
		for (let l = Math.min(maxCjkKey, run.length - i); l >= 1; l--) {
			const t = lookup(run.slice(i, i + l));
			if (t) {
				hit = t;
				len = l;
				break;
			}
		}
		if (hit) {
			flush();
			out.push(hit);
			i += len;
		} else {
			unk += run[i];
			i++;
		}
	}
	flush();
	return out;
}

/** Splits an utterance into classified tokens. Multi-word phrases ("go ahead", "do not") become one token. */
export function tokenise(text: string): Tok[] {
	const words = fold(text).split(" ").filter(Boolean);
	// Pieces: Latin words (elision-split) and CJK runs.
	const pieces: string[] = [];
	for (const w of words) {
		for (const part of w.split(CJK_RUN).filter(Boolean)) {
			if (hasCjk(part)) pieces.push(part);
			else if (part.includes("'") && !table.has(part)) {
				const [a, ...rest] = part.split("'");
				if (a !== undefined && ELISION.has(a)) pieces.push(...rest.filter(Boolean));
				else pieces.push(...part.split("'").filter(Boolean));
			} else pieces.push(part);
		}
	}
	const out: Tok[] = [];
	for (let i = 0; i < pieces.length; ) {
		const p = pieces[i]!;
		if (hasCjk(p)) {
			out.push(...segmentCjk(p));
			i++;
			continue;
		}
		let done = false;
		for (let n = Math.min(4, pieces.length - i); n >= 2 && !done; n--) {
			const span = pieces.slice(i, i + n);
			if (span.some(hasCjk)) continue;
			const t = lookup(span.join(" "));
			if (t) {
				out.push(t);
				i += n;
				done = true;
			}
		}
		if (done) continue;
		out.push(lookup(p) ?? { kind: "unk", text: p });
		i++;
	}
	return out;
}

/** Looks up one folded word (for label polarity checks). */
export const lookupWord = (word: string): Tok | undefined => lookup(fold(word));
