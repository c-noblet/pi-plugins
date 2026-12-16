/**
 * Language router (pure, Android-safe): decides which language a reply is spoken in, and with which provider/voice.
 *
 * - `resolveLanguage`: config override (anything but "auto") forces; else text detection, with the Whisper
 *   language of the user's last utterance (then the config default) as tiebreaker for short/ambiguous text.
 * - `routeLanguage` / `voiceFor`: per-language voice (`voices.{en,fr,de,ja}`) and preferred provider
 *   (`providers.{lang}`); an unknown language routes as the config default language.
 * - `selectProvider`: picks from a LIVE list of TtsProviders, so ticket 10 registers Piper/Kokoro by pushing onto
 *   that list (and optionally naming it in `providers.{lang}`) without touching the router.
 */
import type { Language, TtsProvider } from "../types.ts";
import { detectLanguage, isSupported, maxChunkChars, type SupportedLanguage } from "./language.ts";

/** Voice ids are per provider (Supertonic: speaker id 0-9); strings are reserved for providers with named voices. */
export type VoiceId = number | string;
export type VoiceTable = Partial<Record<SupportedLanguage, VoiceId>>;

/** No human has compared the voices per language yet (Supertonic voices are language-independent), so every language starts on the vendor's sid 6. */
export const DEFAULT_VOICE_SID = 6;
export const DEFAULT_VOICES: Readonly<Record<SupportedLanguage, VoiceId>> = { en: 6, fr: 6, de: 6, ja: 6 };

export interface RouterSettings {
	/** Config `language`: "auto" or a language code. */
	language: string;
	/** Config default language for unknown languages; unsupported/"auto" -> en. */
	defaultLanguage?: string;
	voices: VoiceTable;
	/** Preferred provider name per language, e.g. { fr: "piper-fr" }. */
	providers: Record<string, string>;
	/** Default voice per NON-primary provider name (e.g. { "kokoro-ja": "jf_alpha" }); missing = the provider's own default. */
	providerVoices?: Record<string, VoiceId>;
}

export interface LanguageRoute {
	/** A supported language (an unknown one is replaced by the default). */
	language: Language;
	voice: VoiceId | undefined;
	/** Preferred provider name for this language (undefined = any ready provider). */
	provider: string | undefined;
	maxChunkChars: number;
}

/** The language to speak `text` in. `userLanguage` = Whisper's language of the last utterance. */
export function resolveLanguage(text: string, setting: string, userLanguage?: Language, defaultLanguage?: Language): Language {
	return isSupported(setting) ? setting : detectLanguage(text, userLanguage, defaultLanguage);
}

const primaryProvider = (name: string | undefined): boolean => name === undefined || name.startsWith("supertonic");

function known(language: Language, s: RouterSettings): SupportedLanguage {
	if (isSupported(language)) return language;
	return isSupported(s.defaultLanguage) ? s.defaultLanguage : "en";
}

/** Voice for `language` when synthesized by `providerName`: the `voices` table for the primary (Supertonic) provider, `providerVoices[name]` for any other, else the provider's own default. */
export function voiceFor(language: Language, providerName: string | undefined, s: RouterSettings): VoiceId | undefined {
	return primaryProvider(providerName) ? s.voices[known(language, s)] : s.providerVoices?.[providerName!];
}

export function routeLanguage(language: Language, s: RouterSettings): LanguageRoute {
	const l = known(language, s);
	return { language: l, voice: s.voices[l], provider: s.providers[l], maxChunkChars: maxChunkChars(l) };
}

/** Preferred (named) ready provider > first ready one supporting the language > first supporting one (its error is then shown). */
export function selectProvider(providers: readonly TtsProvider[], language: Language, preferred?: string): TtsProvider | undefined {
	const ok = providers.filter((p) => p.supports(language));
	return ok.find((p) => p.name === preferred && p.isReady()) ?? ok.find((p) => p.isReady()) ?? ok[0];
}

/**
 * Ordered fallback chain for a language: the preferred provider if it is ready, then every other READY provider that
 * supports the language (list order). Not-ready providers are skipped; an empty chain means nothing can speak it now.
 */
export function providerChain(providers: readonly TtsProvider[], language: Language, preferred?: string): TtsProvider[] {
	const ready = providers.filter((p) => p.supports(language) && p.isReady());
	const first = ready.find((p) => p.name === preferred);
	return first ? [first, ...ready.filter((p) => p !== first)] : ready;
}

/**
 * Maps what the user typed in `/handsfree provider <lang> <name>` to a registered provider name that supports `language`:
 * an exact name, or a family alias ("piper" -> "piper-fr" for fr, "supertonic" -> "supertonic-3"). Undefined = unknown or unsupported.
 */
export function resolveProviderName(input: string, language: Language, providers: readonly TtsProvider[]): string | undefined {
	const want = input.trim().toLowerCase();
	const ok = providers.filter((p) => p.supports(language));
	return (ok.find((p) => p.name.toLowerCase() === want) ?? ok.find((p) => p.name.toLowerCase().startsWith(`${want}-`)))?.name;
}
