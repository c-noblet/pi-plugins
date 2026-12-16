import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPlan, formatStatus, parseCommand } from "../commands.ts";
import { initialState } from "../core/state-machine.ts";

test("parseCommand", () => {
	assert.deepEqual(parseCommand(""), { kind: "status" });
	assert.deepEqual(parseCommand("  ON "), { kind: "on" });
	assert.deepEqual(parseCommand("off"), { kind: "off" });
	assert.deepEqual(parseCommand("status"), { kind: "status" });
	assert.deepEqual(parseCommand("sim say hello  there"), { kind: "sim", args: "say hello there" });
	assert.deepEqual(parseCommand("bogus x"), { kind: "unknown", input: "bogus x" });
});

test("formatStatus shows state, mode and adapter", () => {
	const s = formatStatus({ ...initialState(), phase: "idle" }, "sim (fake, no audio)");
	assert.match(s, /handsfree: idle/);
	assert.match(s, /mode: summary/);
	assert.match(s, /adapter: sim \(fake, no audio\)/);
});

test("parseCommand mode", () => {
	assert.deepEqual(parseCommand("mode"), { kind: "mode", mode: undefined });
	assert.deepEqual(parseCommand("mode FULL"), { kind: "mode", mode: "full" });
	assert.deepEqual(parseCommand("mode summary"), { kind: "mode", mode: "summary" });
	assert.deepEqual(parseCommand("mode off"), { kind: "mode", mode: "off" });
	assert.deepEqual(parseCommand("mode loud"), { kind: "unknown", input: "mode loud" });
	assert.deepEqual(parseCommand("mode full extra"), { kind: "unknown", input: "mode full extra" });
});

test("formatPlan and the last plan in status", () => {
	assert.equal(formatPlan([]), "(nothing)");
	assert.equal(formatPlan([{ text: "Hi.", language: "en" }, { text: "Bye.", language: "en" }]), "[en, 2 chunks] Hi. | Bye.");
	assert.match(formatPlan([{ text: "x".repeat(400), language: "fr" }]), /^\[fr, 1 chunk\] x+\.\.\.$/);
	assert.match(formatStatus({ ...initialState(), phase: "idle" }, "sim", [{ text: "Hi.", language: "en" }]), /last plan: \[en, 1 chunk\] Hi\./);
	assert.doesNotMatch(formatStatus({ ...initialState(), phase: "idle" }, "sim"), /last plan/);
});

test("parseCommand: voice, speed and download targets", () => {
	assert.deepEqual(parseCommand("voice"), { kind: "voice", voice: undefined });
	assert.deepEqual(parseCommand("voice 3"), { kind: "voice", voice: 3 });
	assert.deepEqual(parseCommand("voice 0"), { kind: "voice", voice: 0 });
	assert.match((parseCommand("voice 10") as { invalid?: string }).invalid!, /0-9/);
	assert.match((parseCommand("voice alice") as { invalid?: string }).invalid!, /0-9/);
	assert.deepEqual(parseCommand("speed"), { kind: "speed", speed: undefined });
	assert.deepEqual(parseCommand("speed 1.25"), { kind: "speed", speed: 1.25 });
	assert.deepEqual(parseCommand("speed .8"), { kind: "speed", speed: 0.8 });
	for (const bad of ["speed 0", "speed 3", "speed fast", "speed 1 2"]) assert.match((parseCommand(bad) as { invalid?: string }).invalid!, /between 0\.5 and 2/, bad);
	assert.deepEqual(parseCommand("download"), { kind: "download", target: "all" });
	assert.deepEqual(parseCommand("download tts"), { kind: "download", target: "tts" });
	assert.deepEqual(parseCommand("download stt"), { kind: "download", target: "stt" });
	assert.equal(parseCommand("download nope").kind, "unknown");
});

test("formatStatus appends speaker diagnostics before the last plan", () => {
	const s = formatStatus({ ...initialState(), phase: "idle" }, "desktop", [{ text: "Hi.", language: "en" }], "f9", ["tts: x"]);
	assert.match(s, /key: f9 \| tts: x \| last plan/);
});

// ---- ticket 09
test("parseCommand: lang", () => {
	assert.deepEqual(parseCommand("lang"), { kind: "lang", language: undefined });
	for (const l of ["auto", "en", "fr", "de", "ja"]) assert.deepEqual(parseCommand(`lang ${l}`), { kind: "lang", language: l });
	assert.deepEqual(parseCommand("LANG FR"), { kind: "lang", language: "fr" });
	assert.match((parseCommand("lang klingon") as { invalid?: string }).invalid!, /auto, en, fr, de, ja/);
	assert.match((parseCommand("lang fr de") as { invalid?: string }).invalid!, /auto, en, fr, de, ja/);
});

test("parseCommand: voice <lang> <id>", () => {
	assert.deepEqual(parseCommand("voice fr 3"), { kind: "voice", language: "fr", voice: 3 });
	assert.deepEqual(parseCommand("voice JA 0"), { kind: "voice", language: "ja", voice: 0 });
	assert.deepEqual(parseCommand("voice de"), { kind: "voice", language: "de", voice: undefined });
	assert.match((parseCommand("voice fr 10") as { invalid?: string }).invalid!, /0-9/);
	assert.match((parseCommand("voice xx 3") as { invalid?: string }).invalid!, /en, fr, de, ja|0-9/);
	assert.match((parseCommand("voice fr 3 4") as { invalid?: string }).invalid!, /voice/);
	// legacy: a bare id sets every language
	assert.deepEqual(parseCommand("voice 3"), { kind: "voice", voice: 3 });
});

test("parseCommand: provider <lang> <name|auto>, provider voice <name> <voice>, download <provider>", () => {
	assert.deepEqual(parseCommand("provider"), { kind: "provider", language: undefined, provider: undefined });
	assert.deepEqual(parseCommand("provider fr"), { kind: "provider", language: "fr", provider: undefined });
	assert.deepEqual(parseCommand("provider fr Piper"), { kind: "provider", language: "fr", provider: "piper" });
	assert.deepEqual(parseCommand("provider ja kokoro-ja"), { kind: "provider", language: "ja", provider: "kokoro-ja" });
	assert.deepEqual(parseCommand("provider de auto"), { kind: "provider", language: "de", provider: "auto" });
	assert.match((parseCommand("provider xx piper") as { invalid?: string }).invalid ?? "", /language must be one of/);
	assert.match((parseCommand("provider fr a b") as { invalid?: string }).invalid ?? "", /usage/);
	assert.deepEqual(parseCommand("provider voice kokoro-ja jm_kumo"), { kind: "providerVoice", provider: "kokoro-ja", voice: "jm_kumo" });
	assert.deepEqual(parseCommand("provider voice kokoro-ja 38"), { kind: "providerVoice", provider: "kokoro-ja", voice: 38 });
	assert.deepEqual(parseCommand("provider voice kokoro-ja"), { kind: "providerVoice", provider: "kokoro-ja", voice: undefined });
	assert.deepEqual(parseCommand("provider voice kokoro-ja auto"), { kind: "providerVoice", provider: "kokoro-ja", voice: "auto" });
	assert.deepEqual(parseCommand("download piper-fr"), { kind: "download", target: "pack", pack: "piper-fr" });
	assert.deepEqual(parseCommand("download fallbacks"), { kind: "download", target: "pack", pack: "fallbacks" });
});

test("parseCommand: tail and vad", () => {
	assert.deepEqual(parseCommand("tail"), { kind: "tail", ms: undefined });
	assert.deepEqual(parseCommand("tail 250"), { kind: "tail", ms: 250 });
	assert.deepEqual(parseCommand("tail headset"), { kind: "tail", ms: 0 });
	assert.deepEqual(parseCommand("tail speakers"), { kind: "tail", ms: 400 });
	for (const bad of ["tail -1", "tail 20000", "tail soon", "tail 1 2", "tail 1.5"]) assert.match((parseCommand(bad) as { invalid?: string }).invalid!, /tail must be/, bad);
	assert.deepEqual(parseCommand("vad"), { kind: "vad", ms: undefined });
	assert.deepEqual(parseCommand("vad 800"), { kind: "vad", ms: 800 });
	for (const bad of ["vad 50", "vad 5000", "vad x"]) assert.match((parseCommand(bad) as { invalid?: string }).invalid!, /vad must be/, bad);
});

test("parseCommand: voice list / voice sample [lang] [n]", () => {
	assert.deepEqual(parseCommand("voice list"), { kind: "voiceList" });
	assert.deepEqual(parseCommand("voice sample"), { kind: "voiceSample", language: undefined, voice: undefined });
	assert.deepEqual(parseCommand("voice sample 3"), { kind: "voiceSample", language: undefined, voice: 3 });
	assert.deepEqual(parseCommand("voice sample fr 3"), { kind: "voiceSample", language: "fr", voice: 3 });
	assert.deepEqual(parseCommand("voice sample 3 fr"), { kind: "voiceSample", language: "fr", voice: 3 });
	for (const bad of ["voice sample 10", "voice sample fr de", "voice sample x", "voice list 3"]) assert.ok((parseCommand(bad) as { invalid?: string }).invalid || parseCommand(bad).kind === "unknown", bad);
	assert.deepEqual(parseCommand("download all"), { kind: "download", target: "all" });
});
