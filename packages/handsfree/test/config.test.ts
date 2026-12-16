import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, configPath, defaultConfig, loadConfig, mergeConfig, routerSettings, saveConfig } from "../config.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hf-config-"));

test("configPath is ~/.config/handsfree/handsfree.json", () => {
	assert.equal(configPath("/home/x"), "/home/x/.config/handsfree/handsfree.json");
});

test("missing file -> defaults, no warning", () => {
	const r = loadConfig(join(tmp(), "nope.json"));
	assert.deepEqual(r.config, DEFAULT_CONFIG);
	assert.equal(r.warning, undefined);
});

test("defaults are copies, not shared", () => {
	defaultConfig().destructiveWords.push("x");
	assert.ok(!DEFAULT_CONFIG.destructiveWords.includes("x"));
});

test("partial file merges over defaults", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ mode: "full", speed: 1.25, toggleKey: "f8" }));
	const r = loadConfig(p);
	assert.equal(r.warning, undefined);
	assert.equal(r.config.mode, "full");
	assert.equal(r.config.speed, 1.25);
	assert.equal(r.config.toggleKey, "f8");
	assert.equal(r.config.echoTailMs, 400);
});

test("malformed JSON -> defaults + exactly one warning", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, "{ not json");
	const r = loadConfig(p);
	assert.deepEqual(r.config, DEFAULT_CONFIG);
	assert.equal(typeof r.warning, "string");
});

test("non-object root -> defaults + warning", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, "[1,2]");
	const r = loadConfig(p);
	assert.deepEqual(r.config, DEFAULT_CONFIG);
	assert.ok(r.warning);
});

test("invalid fields fall back individually, valid ones kept, one warning naming them", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ mode: "loud", speed: "fast", autoSend: false, numThreads: 0 }));
	const r = loadConfig(p);
	assert.equal(r.config.mode, "summary");
	assert.equal(r.config.speed, 1);
	assert.equal(r.config.autoSend, false);
	assert.match(r.warning!, /mode, speed, numThreads/);
});

test("save then load round-trips; creates directories", () => {
	const p = join(tmp(), "a", "b", "handsfree.json");
	const c = { ...defaultConfig(), enabled: true, voice: 3, providers: { fr: "piper" } };
	saveConfig(c, p);
	assert.deepEqual(loadConfig(p), { config: c });
});

test("save is atomic: no temp files left, file mode 0600", () => {
	const dir = tmp();
	const p = join(dir, "handsfree.json");
	saveConfig(defaultConfig(), p);
	saveConfig({ ...defaultConfig(), mode: "off" }, p);
	assert.deepEqual(readdirSync(dir), ["handsfree.json"]);
	assert.equal(statSync(p).mode & 0o777, 0o600);
	assert.equal(JSON.parse(readFileSync(p, "utf8")).mode, "off");
});

test("a failed save leaves the previous file intact", () => {
	const dir = tmp();
	const p = join(dir, "handsfree.json");
	saveConfig({ ...defaultConfig(), mode: "full" }, p);
	const bad = { ...defaultConfig(), models: { sttDir: 1n as unknown as string } }; // JSON.stringify throws on BigInt
	assert.throws(() => saveConfig(bad, p));
	assert.equal(loadConfig(p).config.mode, "full");
	assert.deepEqual(readdirSync(dir), ["handsfree.json"]);
});

test("unreadable path (directory) -> defaults + warning", () => {
	const dir = tmp();
	mkdirSync(join(dir, "d"));
	const r = loadConfig(join(dir, "d"));
	assert.deepEqual(r.config, DEFAULT_CONFIG);
	assert.ok(r.warning);
});

test("answer-safety fields: defaults, valid values, invalid values fall back", () => {
	assert.equal(DEFAULT_CONFIG.declineOnGiveUp, false);
	assert.equal(DEFAULT_CONFIG.confirmTimeoutSec, 30);
	const dir = tmp();
	const p = join(dir, "handsfree.json");
	writeFileSync(p, JSON.stringify({ declineOnGiveUp: true, confirmTimeoutSec: 10 }));
	const ok = loadConfig(p).config;
	assert.equal(ok.declineOnGiveUp, true);
	assert.equal(ok.confirmTimeoutSec, 10);
	writeFileSync(p, JSON.stringify({ declineOnGiveUp: "yes", confirmTimeoutSec: 0 }));
	const r = loadConfig(p);
	assert.equal(r.config.declineOnGiveUp, false);
	assert.equal(r.config.confirmTimeoutSec, 30);
	assert.ok(r.warning);
});

// ---- ticket 09: per-language voices
test("voices default to the full table; language defaults to auto", () => {
	assert.deepEqual(defaultConfig().voices, { en: 6, fr: 6, de: 6, ja: 6 });
	assert.equal(defaultConfig().language, "auto");
});

test("partial voices merge per language over the defaults", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ voices: { fr: 2, ja: "3" } }));
	const r = loadConfig(p);
	assert.equal(r.warning, undefined);
	assert.deepEqual(r.config.voices, { en: 6, fr: 2, de: 6, ja: "3" });
});

test("legacy `voice` seeds languages the file's voices table does not name", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ voice: 3, voices: { ja: 8 } }));
	assert.deepEqual(loadConfig(p).config.voices, { en: 3, fr: 3, de: 3, ja: 8 });
});

test("invalid voices -> defaults for the whole key + one warning; unknown language keys are rejected", () => {
	for (const bad of [{ fr: -1 }, { fr: "" }, { xx: 2 }, [1], "x", { fr: 1.5 }]) {
		const p = join(tmp(), "c.json");
		writeFileSync(p, JSON.stringify({ voices: bad }));
		const r = loadConfig(p);
		assert.deepEqual(r.config.voices, { en: 6, fr: 6, de: 6, ja: 6 }, JSON.stringify(bad));
		assert.match(r.warning!, /voices/);
	}
});

test("language must be auto or a supported code", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ language: "klingon" }));
	const r = loadConfig(p);
	assert.equal(r.config.language, "auto");
	assert.match(r.warning!, /language/);
	writeFileSync(p, JSON.stringify({ language: "ja" }));
	assert.equal(loadConfig(p).config.language, "ja");
});

test("config: providerVoices (per non-primary provider) validated; providers values must be strings", () => {
	const bad: string[] = [];
	const c = mergeConfig({ providerVoices: { "kokoro-ja": "jf_alpha", "piper-fr": 0 }, providers: { ja: "kokoro-ja" } }, bad);
	assert.deepEqual(c.providerVoices, { "kokoro-ja": "jf_alpha", "piper-fr": 0 });
	assert.deepEqual(bad, []);
	const bad2: string[] = [];
	const d = mergeConfig({ providerVoices: { x: -1 } }, bad2);
	assert.deepEqual(d.providerVoices, {});
	assert.deepEqual(bad2, ["providerVoices"]);
	assert.deepEqual(routerSettings({ ...defaultConfig(), providers: { fr: "piper-fr" }, providerVoices: { "piper-fr": 0 } }).providerVoices, { "piper-fr": 0 });
});

test("longFormWarnRssMb: default 2000, validated from the file, HANDSFREE_LONG_FORM_WARN_RSS_MB overrides", () => {
	assert.equal(defaultConfig().longFormWarnRssMb, 2000);
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ longFormWarnRssMb: 3000 }));
	assert.equal(loadConfig(p, {}).config.longFormWarnRssMb, 3000);
	writeFileSync(p, JSON.stringify({ longFormWarnRssMb: 5 }));
	const bad = loadConfig(p, {});
	assert.equal(bad.config.longFormWarnRssMb, 2000);
	assert.match(bad.warning ?? "", /longFormWarnRssMb/);
	assert.equal(loadConfig(join(tmp(), "none.json"), { HANDSFREE_LONG_FORM_WARN_RSS_MB: "1500" }).config.longFormWarnRssMb, 1500);
	assert.match(loadConfig(join(tmp(), "none.json"), { HANDSFREE_LONG_FORM_WARN_RSS_MB: "9" }).warning ?? "", /HANDSFREE_LONG_FORM_WARN_RSS_MB/);
});

test("echoTailMs (0 = headset) and vadHoldoffMs load and validate", () => {
	assert.equal(DEFAULT_CONFIG.vadHoldoffMs, 500);
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ echoTailMs: 0, vadHoldoffMs: 900 }));
	const r = loadConfig(p);
	assert.equal(r.config.echoTailMs, 0);
	assert.equal(r.config.vadHoldoffMs, 900);
	writeFileSync(p, JSON.stringify({ vadHoldoffMs: 10 }));
	const bad = loadConfig(p);
	assert.equal(bad.config.vadHoldoffMs, 500);
	assert.ok(bad.warning);
});

test("config round-trip: voice, per-language voices, speed and models survive save -> load", () => {
	const p = join(tmp(), "nested", "handsfree.json");
	const c = { ...defaultConfig(), speed: 1.3, voices: { en: 2, fr: 5, de: 6, ja: 9 }, models: { sttDir: "/x/whisper" } };
	saveConfig(c, p);
	assert.equal(statSync(p).mode & 0o777, 0o600);
	const back = loadConfig(p, {});
	assert.equal(back.warning, undefined);
	assert.equal(back.config.speed, 1.3);
	assert.deepEqual(back.config.voices, { en: 2, fr: 5, de: 6, ja: 9 });
	assert.deepEqual(back.config.models, { sttDir: "/x/whisper" });
});
