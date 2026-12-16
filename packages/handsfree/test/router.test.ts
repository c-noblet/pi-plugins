import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_VOICES, providerChain, resolveLanguage, resolveProviderName, routeLanguage, selectProvider, voiceFor, type RouterSettings } from "../core/speech/router.ts";
import type { TtsProvider } from "../core/types.ts";

const settings = (over: Partial<RouterSettings> = {}): RouterSettings => ({
	language: "auto", defaultLanguage: "en", voices: { ...DEFAULT_VOICES }, providers: {}, ...over,
});

const fake = (name: string, langs: string[], ready = true): TtsProvider => ({
	name, supports: (l) => langs.includes(l), isReady: () => ready, notReadyMessage: () => `${name} missing`,
	synthesize: async () => ({ audioSeconds: 0, synthMs: 0 }),
});

test("each language code -> route with its voice, chunk size and tts language", () => {
	const s = settings({ voices: { en: 1, fr: 2, de: 3, ja: 4 } });
	assert.deepEqual(routeLanguage("en", s), { language: "en", voice: 1, provider: undefined, maxChunkChars: 300 });
	assert.deepEqual(routeLanguage("fr", s), { language: "fr", voice: 2, provider: undefined, maxChunkChars: 300 });
	assert.deepEqual(routeLanguage("de", s), { language: "de", voice: 3, provider: undefined, maxChunkChars: 300 });
	assert.deepEqual(routeLanguage("ja", s), { language: "ja", voice: 4, provider: undefined, maxChunkChars: 120 });
});

test("unknown language -> config default language (supported), else en", () => {
	assert.equal(routeLanguage("xx", settings({ defaultLanguage: "de" })).language, "de");
	assert.equal(routeLanguage("zh", settings({ defaultLanguage: "auto" })).language, "en");
	assert.equal(routeLanguage("", settings()).language, "en");
});

test("per-language provider preference comes from config.providers", () => {
	assert.equal(routeLanguage("fr", settings({ providers: { fr: "piper" } })).provider, "piper");
	assert.equal(routeLanguage("de", settings({ providers: { fr: "piper" } })).provider, undefined);
});

test("voiceFor: config table for the primary provider, undefined (provider default) for others", () => {
	const s = settings({ voices: { en: 6, fr: 2, de: 6, ja: 9 } });
	assert.equal(voiceFor("fr", "supertonic-3", s), 2);
	assert.equal(voiceFor("ja", undefined, s), 9);
	assert.equal(voiceFor("fr", "piper", s), undefined);
	assert.equal(voiceFor("xx", "supertonic-3", settings({ defaultLanguage: "ja", voices: { ...DEFAULT_VOICES, ja: 4 } })), 4);
});

test("resolveLanguage: forced setting wins; auto detects text, then fallbacks", () => {
	assert.equal(resolveLanguage("Hello there, this is English and it is long.", "ja", "en"), "ja");
	assert.equal(resolveLanguage("Hello there, this is English and it is long.", "auto", "fr"), "en");
	assert.equal(resolveLanguage("OK", "auto", "fr", "de"), "fr"); // whisper language = tiebreaker
	assert.equal(resolveLanguage("OK", "auto", "xx", "de"), "de");
	assert.equal(resolveLanguage("OK", "bogus", "ja"), "ja"); // unsupported setting == auto
});

test("selectProvider: preferred ready > first ready supporting > first supporting; pluggable by pushing", () => {
	const st = fake("supertonic-3", ["en", "fr", "de", "ja"]);
	const providers: TtsProvider[] = [st];
	assert.equal(selectProvider(providers, "fr")?.name, "supertonic-3");
	providers.push(fake("piper", ["fr", "de"])); // T10 registers: no router change
	assert.equal(selectProvider(providers, "fr")?.name, "supertonic-3");
	assert.equal(selectProvider(providers, "fr", "piper")?.name, "piper");
	assert.equal(selectProvider(providers, "ja", "piper")?.name, "supertonic-3"); // preferred does not support
	const down = [fake("supertonic-3", ["fr"], false), fake("piper", ["fr"])];
	assert.equal(selectProvider(down, "fr")?.name, "piper"); // not-ready primary -> ready fallback
	assert.equal(selectProvider([fake("a", ["fr"], false)], "fr")?.name, "a"); // none ready -> first supporting (error surfaces)
	assert.equal(selectProvider(providers, "xx"), undefined);
	assert.equal(selectProvider([fake("p", ["fr"], false), fake("q", ["fr"])], "fr", "p")?.name, "q"); // preferred not ready -> next ready
});

test("voiceFor: providerVoices applies to the named non-primary provider; supertonic keeps the per-language table", () => {
	const s = settings({ voices: { en: 1, fr: 2, de: 3, ja: 4 }, providerVoices: { "kokoro-ja": "jf_alpha", "piper-fr": 0 } });
	assert.equal(voiceFor("ja", "kokoro-ja", s), "jf_alpha");
	assert.equal(voiceFor("fr", "piper-fr", s), 0);
	assert.equal(voiceFor("de", "piper-de", s), undefined, "no entry -> provider default");
	assert.equal(voiceFor("fr", "supertonic-3", s), 2);
});

test("providerChain: preferred ready first, then other ready supporters in list order, never not-ready ones", () => {
	const ps = [fake("supertonic-3", ["en", "fr"]), fake("piper-fr", ["fr"]), fake("down", ["fr"], false), fake("other", ["fr"])];
	assert.deepEqual(providerChain(ps, "fr").map((p) => p.name), ["supertonic-3", "piper-fr", "other"]);
	assert.deepEqual(providerChain(ps, "fr", "piper-fr").map((p) => p.name), ["piper-fr", "supertonic-3", "other"]);
	assert.deepEqual(providerChain(ps, "fr", "down").map((p) => p.name), ["supertonic-3", "piper-fr", "other"], "preferred not ready -> skipped");
	assert.deepEqual(providerChain(ps, "ja"), []);
	assert.deepEqual(providerChain(ps, "fr", "nope").map((p) => p.name), ["supertonic-3", "piper-fr", "other"]);
});

test("resolveProviderName: exact name, family alias for the language, case-insensitive; unknown/unsupported -> undefined", () => {
	const ps = [fake("supertonic-3", ["en", "fr", "de", "ja"]), fake("piper-fr", ["fr"]), fake("piper-de", ["de"]), fake("kokoro-ja", ["ja"])];
	assert.equal(resolveProviderName("piper-fr", "fr", ps), "piper-fr");
	assert.equal(resolveProviderName("PIPER", "de", ps), "piper-de");
	assert.equal(resolveProviderName("piper", "fr", ps), "piper-fr");
	assert.equal(resolveProviderName("kokoro", "ja", ps), "kokoro-ja");
	assert.equal(resolveProviderName("supertonic", "ja", ps), "supertonic-3");
	assert.equal(resolveProviderName("piper", "ja", ps), undefined, "no piper for ja");
	assert.equal(resolveProviderName("piper-fr", "de", ps), undefined, "exists but does not support de");
	assert.equal(resolveProviderName("nope", "fr", ps), undefined);
});
