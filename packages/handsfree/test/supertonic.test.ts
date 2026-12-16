import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as fsMod from "node:fs";
import { createSupertonicProvider, resolveSid, type SherpaTtsNs } from "../adapters/desktop/supertonic.ts";
import { ensureSupertonicDownloaded, findSupertonicModel, SENTINEL_FILE, SUPERTONIC_NAME, ttsModelMissingMessage } from "../adapters/desktop/tts-model.ts";

const FILES = ["duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx", "vocoder.int8.onnx", "tts.json", "unicode_indexer.bin", "voice.bin"];
const mkModel = (dir: string) => {
	mkdirSync(dir, { recursive: true });
	for (const f of FILES) writeFileSync(join(dir, f), "x");
};
const tmp = () => mkdtempSync(join(tmpdir(), "hf-tts-"));

test("findSupertonicModel: files directly in the dir, in a sherpa subfolder, or missing/incomplete", () => {
	const a = tmp();
	assert.equal(findSupertonicModel(a), undefined);
	assert.equal(findSupertonicModel(join(a, "nope")), undefined);
	mkModel(join(a, SUPERTONIC_NAME));
	assert.equal(findSupertonicModel(a)?.dir, join(a, SUPERTONIC_NAME));
	const b = tmp();
	mkModel(b);
	assert.equal(findSupertonicModel(b)?.vocoder, join(b, "vocoder.int8.onnx"));
	rmSync(join(a, SUPERTONIC_NAME, "voice.bin"));
	assert.equal(findSupertonicModel(a), undefined, "incomplete install is not accepted");
	assert.match(ttsModelMissingMessage(a), /\/handsfree download tts/);
});

test("resolveSid", () => {
	assert.equal(resolveSid(undefined), undefined);
	assert.equal(resolveSid(3), 3);
	assert.equal(resolveSid("7"), 7);
	assert.equal(resolveSid(10), undefined);
	assert.equal(resolveSid(-1), undefined);
	assert.equal(resolveSid("alice"), undefined);
});

function fakeSherpa(opts: { callbacks?: Float32Array[]; returned?: Float32Array } = {}) {
	const calls: { text: string; gc: Record<string, unknown>; ctor: unknown; returns: unknown[] }[] = [];
	let active = 0;
	let maxActive = 0;
	const ns: SherpaTtsNs = {
		GenerationConfig: class {
			constructor(o: Record<string, unknown>) {
				Object.assign(this, o);
			}
		},
		OfflineTts: {
			async createAsync(config) {
				return {
					sampleRate: 100,
					numSpeakers: 10,
					async generateAsync(req) {
						active++;
						maxActive = Math.max(maxActive, active);
						const returns: unknown[] = [];
						await new Promise((r) => setImmediate(r));
						for (const s of opts.callbacks ?? [new Float32Array(100).fill(0.5)]) {
							const copy = s;
							returns.push(req.onProgress({ samples: copy, progress: 0.5 }));
							if (returns.at(-1) === 0) break;
						}
						calls.push({ text: req.text, gc: req.generationConfig as Record<string, unknown>, ctor: config, returns });
						active--;
						return { samples: opts.returned ?? new Float32Array(0), sampleRate: 100 };
					},
				};
			},
		},
	};
	return { ns, calls, maxActive: () => maxActive };
}

test("provider: loads from the model dir with 4 threads, passes sid/speed/steps/lang, delivers copies", async () => {
	const dir = tmp();
	mkModel(dir);
	const fs = fakeSherpa();
	const p = createSupertonicProvider({ dir, numThreads: () => 4, numSteps: () => 8, loadSherpa: async () => fs.ns });
	assert.equal(p.isReady(), true);
	assert.deepEqual([p.supports("en"), p.supports("fr"), p.supports("de"), p.supports("ja"), p.supports("es")], [true, true, true, true, false]);
	const got: Float32Array[] = [];
	const r = await p.synthesize({ text: "Bonjour.", language: "fr", voice: 2, speed: 1.1 }, (c) => got.push(c.samples), new AbortController().signal);
	assert.equal(got.length, 1);
	assert.equal(r.audioSeconds, 1);
	const c = fs.calls[0]!;
	assert.deepEqual({ ...c.gc }, { sid: 2, speed: 1.1, numSteps: 8, extra: { lang: "fr" } });
	const cfg = c.ctor as { model: { numThreads: number; supertonic: { vocoder: string } }; maxNumSentences: number };
	assert.equal(cfg.model.numThreads, 4);
	assert.equal(cfg.model.supertonic.vocoder, join(dir, "vocoder.int8.onnx"));
	// default voice is sid 6
	await p.synthesize({ text: "Hi.", language: "en", voice: undefined, speed: 1 }, () => {}, new AbortController().signal);
	assert.equal((fs.calls[1]!.gc as { sid: number }).sid, 6);
	// ticket 09: per-language lang + a numeric-string voice from the config table; junk voice -> default
	await p.synthesize({ text: "こんにちは。", language: "ja", voice: "4", speed: 1 }, () => {}, new AbortController().signal);
	assert.deepEqual({ ...(fs.calls[2]!.gc as object) }, { sid: 4, speed: 1, numSteps: 8, extra: { lang: "ja" } });
	await p.synthesize({ text: "Hallo.", language: "de", voice: "alice", speed: 1 }, () => {}, new AbortController().signal);
	assert.deepEqual({ ...(fs.calls[3]!.gc as object) }, { sid: 6, speed: 1, numSteps: 8, extra: { lang: "de" } });
});

test("provider: returning 0 from the callback on abort; audio after abort is not delivered", async () => {
	const dir = tmp();
	mkModel(dir);
	const fs = fakeSherpa({ callbacks: [new Float32Array(100), new Float32Array(100), new Float32Array(100)] });
	const p = createSupertonicProvider({ dir, numThreads: () => 4, numSteps: () => 8, loadSherpa: async () => fs.ns });
	const ac = new AbortController();
	let n = 0;
	const r = await p.synthesize({ text: "x", language: "en", voice: 6, speed: 1 }, () => void (++n === 1 && ac.abort()), ac.signal);
	assert.equal(n, 1);
	assert.deepEqual(fs.calls[0]!.returns, [1, 0], "second callback got 0 = stop");
	assert.equal(r.audioSeconds, 1);
	// aborted before start: engine untouched
	const r2 = await p.synthesize({ text: "x", language: "en", voice: 6, speed: 1 }, () => assert.fail("no audio"), ac.signal);
	assert.equal(r2.audioSeconds, 0);
	assert.equal(fs.calls.length, 1);
});

test("provider: falls back to the returned audio when no progress callback fired; requests never overlap", async () => {
	const dir = tmp();
	mkModel(dir);
	const fs = fakeSherpa({ callbacks: [], returned: new Float32Array(250) });
	const p = createSupertonicProvider({ dir, numThreads: () => 4, numSteps: () => 8, loadSherpa: async () => fs.ns });
	const got: number[] = [];
	const sig = new AbortController().signal;
	await Promise.all([1, 2, 3].map(() => p.synthesize({ text: "x", language: "en", voice: 6, speed: 1 }, (c) => got.push(c.samples.length), sig)));
	assert.deepEqual(got, [250, 250, 250]);
	assert.equal(fs.maxActive(), 1);
});

test("provider: not ready without a model; load failure is retried, not cached", async () => {
	const dir = tmp();
	const p = createSupertonicProvider({ dir, numThreads: () => 4, numSteps: () => 8 });
	assert.equal(p.isReady(), false);
	assert.match(p.notReadyMessage(), /download tts/);
	await assert.rejects(p.synthesize({ text: "x", language: "en", voice: 6, speed: 1 }, () => {}, new AbortController().signal), /Supertonic TTS model not found/);
	mkModel(dir); // user ran the download
	let tries = 0;
	const fs = fakeSherpa();
	const q = createSupertonicProvider({
		dir, numThreads: () => 4, numSteps: () => 8,
		loadSherpa: async () => {
			if (tries++ === 0) throw new Error("addon missing");
			return fs.ns;
		},
	});
	await assert.rejects(q.warmUp!(), /addon missing/);
	await q.warmUp!();
	assert.equal(tries, 2);
});

// ------------------------------------------------------------------ download

function tarball(): { data: Uint8Array; root: string } {
	const root = tmp();
	mkModel(join(root, "src", SUPERTONIC_NAME));
	const out = join(root, "m.tar.bz2");
	const r = spawnSync("tar", ["-cjf", out, "-C", join(root, "src"), SUPERTONIC_NAME]);
	assert.equal(r.status, 0);
	return { data: new Uint8Array(fsMod.readFileSync(out)), root };
}

const respond = (data: Uint8Array, status = 200): typeof fetch =>
	(async () => new Response(status === 200 ? data : null, { status, headers: { "content-length": String(data.length) } })) as typeof fetch;

test("download: fetch -> extract -> sentinel; no leftovers; progress phases; second call reuses", async () => {
	const { data } = tarball();
	const base = tmp();
	const phases: string[] = [];
	const paths = await ensureSupertonicDownloaded(base, (p) => phases.push(p.phase), undefined, { fetch: respond(data), sha256: null });
	assert.equal(paths.dir, join(base, SUPERTONIC_NAME));
	assert.ok(existsSync(join(paths.dir, SENTINEL_FILE)));
	assert.deepEqual(readdirSync(base), [SUPERTONIC_NAME], "archive/part/temp removed");
	assert.deepEqual([...new Set(phases)], ["downloading", "extracting", "verifying"]);
	let fetched = false;
	const again = await ensureSupertonicDownloaded(base, () => {}, undefined, { fetch: (async () => ((fetched = true), new Response(null))) as typeof fetch });
	assert.equal(again.dir, paths.dir);
	assert.equal(fetched, false);
});

test("download: HTTP error / bad archive / abort leave nothing behind and no sentinel", async () => {
	const base = tmp();
	await assert.rejects(ensureSupertonicDownloaded(base, () => {}, undefined, { fetch: respond(new Uint8Array(0), 404) }), /HTTP 404/);
	assert.deepEqual(readdirSync(base), []);
	await assert.rejects(ensureSupertonicDownloaded(base, () => {}, undefined, { fetch: respond(new Uint8Array([1, 2, 3])), sha256: null }), /tar exited/);
	assert.deepEqual(readdirSync(base), []);
	const empty = tmp();
	writeFileSync(join(empty, "x"), "x");
	const r = spawnSync("tar", ["-cjf", join(empty, "e.tar.bz2"), "-C", empty, "x"]);
	assert.equal(r.status, 0);
	const data = new Uint8Array(fsMod.readFileSync(join(empty, "e.tar.bz2")));
	await assert.rejects(ensureSupertonicDownloaded(base, () => {}, undefined, { fetch: respond(data), sha256: null }), /expected Supertonic model files/);
	assert.deepEqual(readdirSync(base), []);
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(ensureSupertonicDownloaded(base, () => {}, ac.signal, { fetch: (async (_u: unknown, init?: RequestInit) => { init?.signal?.throwIfAborted(); return new Response(null); }) as typeof fetch }));
	assert.deepEqual(readdirSync(base), []);
});
