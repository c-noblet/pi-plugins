import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
	VOICE_PACKS, createFallbackProviders, createVoicePackProvider, ensurePackDownloaded, findPackModel, modelConfig, packByName, packMissingMessage,
	resolvePackSid, type SherpaVoiceNs, type VoicePack,
} from "../adapters/desktop/sherpa-voices.ts";
import { createSupertonicProvider, type SherpaTtsNs } from "../adapters/desktop/supertonic.ts";
import { SENTINEL_FILE } from "../adapters/desktop/model-download.ts";
import type { TtsProvider } from "../core/types.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hf-pack-"));
const fr = packByName("piper-fr")!;
const ja = packByName("kokoro-ja")!;

function mkPack(pack: VoicePack, dir: string): void {
	mkdirSync(join(dir, "espeak-ng-data"), { recursive: true });
	writeFileSync(join(dir, "espeak-ng-data", "phontab"), "x");
	writeFileSync(join(dir, "tokens.txt"), "x");
	if (pack.family === "kokoro") {
		writeFileSync(join(dir, "model.int8.onnx"), "x");
		writeFileSync(join(dir, "voices.bin"), "x");
	} else writeFileSync(join(dir, "voice.onnx"), "x");
}

test("catalogue: fr/de piper and ja kokoro, unique names, every language of the router has a fallback except en", () => {
	assert.deepEqual(VOICE_PACKS.map((p) => [p.name, p.languages.join()]), [["piper-fr", "fr"], ["piper-de", "de"], ["kokoro-ja", "ja"]]);
	assert.equal(new Set(VOICE_PACKS.map((p) => p.dirName)).size, VOICE_PACKS.length);
	assert.ok(VOICE_PACKS.every((p) => p.archive.endsWith("int8") || p.archive.includes("-int8-")));
});

test("resolvePackSid: ids, numeric strings, kokoro voice names; junk -> pack default", () => {
	assert.equal(resolvePackSid(ja, "jm_kumo"), 41);
	assert.equal(resolvePackSid(ja, 38), 38);
	assert.equal(resolvePackSid(ja, "39"), 39);
	assert.equal(resolvePackSid(ja, 54), 37);
	assert.equal(resolvePackSid(ja, "nope"), 37);
	assert.equal(resolvePackSid(ja, undefined), 37);
	assert.equal(resolvePackSid(fr, 3), 0, "single-speaker pack ignores out-of-range ids");
	assert.equal(resolvePackSid(fr, 0), 0);
});

test("findPackModel: files directly, in the archive subfolder, incomplete = missing", () => {
	const a = tmp();
	assert.equal(findPackModel(fr, a), undefined);
	assert.equal(findPackModel(fr, join(a, "nope")), undefined);
	mkPack(fr, join(a, fr.archive));
	assert.equal(findPackModel(fr, a)?.model, join(a, fr.archive, "voice.onnx"));
	const b = tmp();
	mkPack(ja, b);
	assert.equal(findPackModel(ja, b)?.voices, join(b, "voices.bin"));
	writeFileSync(join(b, "voices.bin"), "");
	assert.equal(findPackModel(ja, b), undefined, "empty voices.bin = incomplete");
	assert.match(packMissingMessage(fr, a), /\/handsfree download piper-fr \(about 21 MB\)/);
});

test("modelConfig: Piper -> vits block, Kokoro -> kokoro block with its espeak language and no Chinese lexicon", () => {
	const m = { dir: "/d", model: "/d/m.onnx", tokens: "/d/t", dataDir: "/d/e", voices: "/d/v" };
	const v = modelConfig(fr, m, 3) as { model: { vits: Record<string, string>; numThreads: number } };
	assert.deepEqual(v.model.vits, { model: "/d/m.onnx", tokens: "/d/t", dataDir: "/d/e" });
	assert.equal(v.model.numThreads, 3);
	const k = modelConfig(ja, m, 2) as { model: { kokoro: Record<string, string> } };
	assert.deepEqual(k.model.kokoro, { model: "/d/m.onnx", voices: "/d/v", tokens: "/d/t", dataDir: "/d/e", lexicon: "", lang: "ja" });
});

// ---- fake runtimes (no audio can be produced without the real model)

function fakeVoiceNs(rate: number, opts: { callbacks?: number; failCreate?: boolean; failGenerate?: boolean } = {}) {
	const created: unknown[] = [];
	const requests: { text: string; sid: number; speed: number }[] = [];
	const ns: SherpaVoiceNs = {
		OfflineTts: {
			async createAsync(config) {
				created.push(config);
				if (opts.failCreate) throw new Error("cannot load model");
				return {
					sampleRate: rate,
					async generateAsync(req) {
						requests.push({ text: req.text, sid: req.sid, speed: req.speed });
						await new Promise((r) => setImmediate(r));
						if (opts.failGenerate) throw new Error("onnx runtime error");
						for (let i = 0; i < (opts.callbacks ?? 2); i++) if (req.onProgress({ samples: new Float32Array(rate / 10).fill(0.25), progress: i }) === 0) break;
						return { samples: new Float32Array(0), sampleRate: rate };
					},
				};
			},
		},
	};
	return { ns, created, requests };
}

function fakeSupertonicNs(): SherpaTtsNs {
	return {
		GenerationConfig: class {
			constructor(o: Record<string, unknown>) {
				Object.assign(this, o);
			}
		},
		OfflineTts: {
			async createAsync() {
				return {
					sampleRate: 1000,
					numSpeakers: 10,
					async generateAsync(req) {
						await new Promise((r) => setImmediate(r));
						for (let i = 0; i < 2; i++) if (req.onProgress({ samples: new Float32Array(100).fill(0.25), progress: i }) === 0) break;
						return { samples: new Float32Array(0), sampleRate: 1000 };
					},
				};
			},
		},
	};
}

interface Rig {
	provider: TtsProvider;
	language: string;
	/** Make the model present / absent. */
	install(on: boolean): void;
}

function packRig(pack: VoicePack): Rig {
	const dir = tmp();
	const fs = fakeVoiceNs(22050);
	return {
		provider: createVoicePackProvider({ pack, dir: () => dir, numThreads: () => 2, loadSherpa: async () => fs.ns }),
		language: pack.languages[0]!,
		install: (on) => (on ? mkPack(pack, dir) : undefined),
	};
}

function supertonicRig(): Rig {
	const dir = tmp();
	return {
		provider: createSupertonicProvider({ dir, numThreads: () => 2, numSteps: () => 8, loadSherpa: async () => fakeSupertonicNs() }),
		language: "fr",
		install: (on) => {
			if (!on) return;
			for (const f of ["duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx", "vocoder.int8.onnx", "tts.json", "unicode_indexer.bin", "voice.bin"]) writeFileSync(join(dir, f), "x");
		},
	};
}

const rigs: [string, () => Rig][] = [["supertonic-3", supertonicRig], ...VOICE_PACKS.map((p): [string, () => Rig] => [p.name, () => packRig(p)])];

// One contract suite for EVERY provider: supports / isReady / notReadyMessage / synthesize / cancel.
for (const [name, make] of rigs) {
	test(`contract [${name}]: supports its languages only; not ready without the model, ready after install`, () => {
		const r = make();
		assert.equal(r.provider.name, name);
		assert.equal(r.provider.supports(r.language), true);
		assert.equal(r.provider.supports("xx"), false);
		assert.equal(r.provider.isReady(), false);
		assert.match(r.provider.notReadyMessage(), /\/handsfree download/);
		r.install(true);
		assert.equal(r.provider.isReady(), true);
	});

	test(`contract [${name}]: synthesize streams copies of PCM and reports audio seconds`, async () => {
		const r = make();
		r.install(true);
		const chunks: { samples: Float32Array; sampleRate: number }[] = [];
		const res = await r.provider.synthesize({ text: "Bonjour.", language: r.language, voice: undefined, speed: 1 }, (c) => chunks.push(c), new AbortController().signal);
		assert.equal(chunks.length, 2);
		assert.ok(chunks.every((c) => c.samples.length > 0 && c.sampleRate > 0));
		assert.ok(Math.abs(res.audioSeconds - chunks.reduce((a, c) => a + c.samples.length / c.sampleRate, 0)) < 1e-9);
		assert.ok(res.synthMs >= 0);
	});

	test(`contract [${name}]: abort before start delivers nothing and resolves (never rejects)`, async () => {
		const r = make();
		r.install(true);
		const ac = new AbortController();
		ac.abort();
		const res = await r.provider.synthesize({ text: "x", language: r.language, voice: undefined, speed: 1 }, () => assert.fail("no audio after abort"), ac.signal);
		assert.equal(res.audioSeconds, 0);
	});

	test(`contract [${name}]: abort during synthesis stops further audio and resolves`, async () => {
		const r = make();
		r.install(true);
		const ac = new AbortController();
		let n = 0;
		const res = await r.provider.synthesize({ text: "x", language: r.language, voice: undefined, speed: 1 }, () => (n++, ac.abort()), ac.signal);
		assert.equal(n, 1, "the callback returns 0 once aborted, so no second chunk arrives");
		assert.ok(res.audioSeconds > 0);
	});

	test(`contract [${name}]: a missing model REJECTS with the download hint (the Speaker turns that into a fallback)`, async () => {
		const r = make();
		await assert.rejects(r.provider.synthesize({ text: "x", language: r.language, voice: undefined, speed: 1 }, () => {}, new AbortController().signal), /\/handsfree download/);
	});
}

test("pack provider: sid/speed/threads reach the engine; engine created once; a model added later is noticed", async () => {
	const dir = tmp();
	const fs = fakeVoiceNs(24000);
	const p = createVoicePackProvider({ pack: ja, dir: () => dir, numThreads: () => 3, loadSherpa: async () => fs.ns });
	assert.equal(p.isReady(), false);
	mkPack(ja, dir);
	assert.equal(p.isReady(), true, "downloaded while pi runs: no restart needed");
	const out: number[] = [];
	await p.synthesize({ text: "a", language: "ja", voice: "jm_kumo", speed: 1.5 }, (c) => out.push(c.sampleRate), new AbortController().signal);
	await p.synthesize({ text: "b", language: "ja", voice: undefined, speed: 1 }, () => {}, new AbortController().signal);
	assert.deepEqual(fs.requests, [{ text: "a", sid: 41, speed: 1.5 }, { text: "b", sid: 37, speed: 1 }]);
	assert.equal(fs.created.length, 1);
	assert.equal((fs.created[0] as { model: { numThreads: number } }).model.numThreads, 3);
	assert.deepEqual(out, [24000, 24000]);
});

test("pack provider: a failing engine load rejects, and is retried on the next call", async () => {
	const dir = tmp();
	mkPack(fr, dir);
	let attempts = 0;
	const good = fakeVoiceNs(22050);
	const p = createVoicePackProvider({ pack: fr, dir: () => dir, numThreads: () => 2, loadSherpa: async () => (++attempts === 1 ? fakeVoiceNs(22050, { failCreate: true }).ns : good.ns) });
	await assert.rejects(p.synthesize({ text: "x", language: "fr", voice: 0, speed: 1 }, () => {}, new AbortController().signal), /cannot load model/);
	const r = await p.synthesize({ text: "x", language: "fr", voice: 0, speed: 1 }, () => {}, new AbortController().signal);
	assert.ok(r.audioSeconds > 0);
});

test("pack provider: an engine error during generation rejects (never a silent empty success)", async () => {
	const dir = tmp();
	mkPack(fr, dir);
	const p = createVoicePackProvider({ pack: fr, dir: () => dir, numThreads: () => 2, loadSherpa: async () => fakeVoiceNs(22050, { failGenerate: true }).ns });
	await assert.rejects(p.synthesize({ text: "x", language: "fr", voice: 0, speed: 1 }, () => {}, new AbortController().signal), /onnx runtime error/);
});

test("createFallbackProviders: one provider per pack, model dir from the config override", () => {
	const dir = tmp();
	mkPack(fr, dir);
	const ps = createFallbackProviders({ numThreads: () => 2, modelDir: (n) => (n === "piper-fr" ? dir : join(dir, "none")) });
	assert.deepEqual(ps.map((p) => [p.name, p.isReady()]), [["piper-fr", true], ["piper-de", false], ["kokoro-ja", false]]);
});

test("download through the shared helper: extracts the archive, writes the sentinel, is then found; bad archive leaves nothing", async () => {
	const base = tmp();
	const src = tmp();
	mkPack(fr, join(src, fr.archive));
	const tar = join(tmp(), "a.tar.bz2");
	assert.equal(spawnSync("tar", ["-cjf", tar, "-C", src, fr.archive]).status, 0);
	const { readFileSync } = await import("node:fs");
	const body = readFileSync(tar);
	const fetchOk = (async () => new Response(body, { status: 200, headers: { "content-length": String(body.length) } })) as typeof fetch;
	const phases: string[] = [];
	const paths = await ensurePackDownloaded(fr, join(base, "m"), (p) => phases.push(p.phase), undefined, { fetch: fetchOk, sha256: null });
	assert.equal(paths.dir, join(base, "m", fr.archive));
	assert.ok(existsSync(join(paths.dir, SENTINEL_FILE)));
	assert.deepEqual([...new Set(phases)], ["downloading", "extracting", "verifying"]);
	assert.deepEqual(readdirSync(join(base, "m")), [fr.archive], "no .part/.extract leftovers");
	// reuse: second call does not fetch
	await ensurePackDownloaded(fr, join(base, "m"), () => {}, undefined, { fetch: (async () => assert.fail("no refetch")) as unknown as typeof fetch });
	// bad archive (wrong contents): rejected, nothing installed
	const bad = tmp();
	mkdirSync(join(bad, fr.archive), { recursive: true });
	writeFileSync(join(bad, fr.archive, "readme"), "x");
	const badTar = join(tmp(), "b.tar.bz2");
	spawnSync("tar", ["-cjf", badTar, "-C", bad, fr.archive]);
	const badBody = readFileSync(badTar);
	await assert.rejects(
		ensurePackDownloaded(fr, join(base, "m2"), () => {}, undefined, { fetch: (async () => new Response(badBody, { status: 200 })) as typeof fetch, sha256: null }),
		/did not contain the expected Piper fr_FR siwis/,
	);
	assert.deepEqual(readdirSync(join(base, "m2")), []);
});
