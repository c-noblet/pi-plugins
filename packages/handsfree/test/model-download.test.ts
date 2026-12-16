import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureWhisperDownloaded, findWhisperModel } from "../adapters/desktop/models.ts";
import { SENTINEL_FILE } from "../adapters/desktop/model-download.ts";
import { MANIFEST } from "../adapters/desktop/model-manifest.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hf-dl-"));

/** A whisper-base-shaped tar.bz2 (inner folder `sherpa-onnx-whisper-base`) padded so it is big enough to cut in half. */
function whisperArchive(): { data: Buffer; sha: string } {
	const root = tmp();
	const inner = join(root, "src", "sherpa-onnx-whisper-base");
	mkdirSync(inner, { recursive: true });
	for (const f of ["base-encoder.int8.onnx", "base-decoder.int8.onnx", "base-tokens.txt"]) writeFileSync(join(inner, f), Buffer.from(f.repeat(50)));
	writeFileSync(join(inner, "noise.bin"), Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919 + (i >> 3) * 31) & 255))); // incompressible-ish
	const out = join(root, "a.tar.bz2");
	assert.equal(spawnSync("tar", ["-cjf", out, "-C", join(root, "src"), "sherpa-onnx-whisper-base"]).status, 0);
	const data = readFileSync(out);
	return { data, sha: createHash("sha256").update(data).digest("hex") };
}

type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void;
async function serve(handler: Handler): Promise<{ url: string; requests: IncomingMessage[]; close: () => void }> {
	const requests: IncomingMessage[] = [];
	const server = createServer((req, res) => handler(req, res, requests.push(req)));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.tar.bz2`, requests, close: () => (server.closeAllConnections(), server.close()) };
}
const sendAll = (res: ServerResponse, data: Buffer): void => void res.writeHead(200, { "content-length": data.length }).end(data);

test("manifest: Whisper base and Supertonic 3 record URL, sha256, size and licence", () => {
	for (const id of ["whisper-base", "supertonic", "piper-fr", "piper-de", "kokoro-ja"]) {
		const m = MANIFEST[id]!;
		assert.match(m.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/(asr|tts)-models\/.+\.tar\.bz2$/, id);
		assert.match(m.sha256, /^[0-9a-f]{64}$/, id);
		assert.ok(m.sizeBytes > 1_000_000 && m.licence && m.licenceUrl.startsWith("https://"), id);
	}
	assert.match(MANIFEST["whisper-base"]!.licence, /MIT/);
	assert.match(MANIFEST.supertonic!.licence, /OpenRAIL/);
});

test("download: verified install puts whisper files directly in the stt dir, atomically, with sentinel and no leftovers", async () => {
	const { data, sha } = whisperArchive();
	const srv = await serve((_q, res) => sendAll(res, data));
	try {
		const base = tmp();
		const dir = join(base, "whisper-base");
		const phases: string[] = [];
		const m = await ensureWhisperDownloaded(dir, (p) => phases.push(p.phase), undefined, { url: srv.url, sha256: sha });
		assert.equal(m.dir, dir);
		assert.ok(findWhisperModel(dir) && existsSync(join(dir, SENTINEL_FILE)));
		assert.deepEqual(readdirSync(base), ["whisper-base"], "no .part / .extract / archive left");
		assert.ok(phases.includes("downloading") && phases.includes("verifying") && phases.includes("extracting"));
	} finally {
		srv.close();
	}
});

test("download: an existing whisper-base dir (rpiv-voice layout) is reused without any request", async () => {
	const srv = await serve((_q, res) => res.writeHead(500).end());
	try {
		const dir = join(tmp(), "whisper-base");
		mkdirSync(dir);
		for (const f of ["base-encoder.int8.onnx", "base-decoder.int8.onnx", "base-tokens.txt"]) writeFileSync(join(dir, f), "x");
		const m = await ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url });
		assert.equal(m.dir, dir);
		assert.equal(srv.requests.length, 0);
		assert.equal(existsSync(join(dir, SENTINEL_FILE)), false, "an existing install is not touched");
	} finally {
		srv.close();
	}
});

test("download: a corrupted file fails the checksum and is re-fetched once", async () => {
	const { data, sha } = whisperArchive();
	const bad = Buffer.from(data);
	bad[bad.length >> 1] ^= 0xff;
	const srv = await serve((_q, res, n) => sendAll(res, n === 1 ? bad : data));
	try {
		const dir = join(tmp(), "whisper-base");
		await ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url, sha256: sha });
		assert.equal(srv.requests.length, 2);
		assert.ok(findWhisperModel(dir));
	} finally {
		srv.close();
	}
});

test("download: corrupt twice = error, nothing installed, nothing left behind", async () => {
	const { data, sha } = whisperArchive();
	const bad = Buffer.from(data);
	bad[10] ^= 0xff;
	const srv = await serve((_q, res) => sendAll(res, bad));
	try {
		const base = tmp();
		await assert.rejects(ensureWhisperDownloaded(join(base, "whisper-base"), () => {}, undefined, { url: srv.url, sha256: sha }), /sha256 check twice/);
		assert.deepEqual(readdirSync(base), []);
	} finally {
		srv.close();
	}
});

test("download: an interrupted download keeps its .part and the next run resumes with a Range request", async () => {
	const { data, sha } = whisperArchive();
	const cut = Math.floor(data.length / 2);
	const srv = await serve((req, res, n) => {
		if (n === 1) {
			res.writeHead(200, { "content-length": data.length });
			res.write(data.subarray(0, cut));
			setTimeout(() => res.destroy(), 20); // connection dies mid-file
			return;
		}
		const m = /bytes=(\d+)-/.exec(String(req.headers.range));
		const from = m ? Number(m[1]) : 0;
		res.writeHead(m ? 206 : 200, { "content-length": data.length - from }).end(data.subarray(from));
	});
	try {
		const base = tmp();
		const dir = join(base, "whisper-base");
		await assert.rejects(ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url, sha256: sha }));
		assert.equal(existsSync(dir), false, "no half-installed model dir is ever visible");
		const part = readdirSync(base).find((n) => n.endsWith(".part"));
		assert.ok(part, "the .part survives the interruption");
		await ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url, sha256: sha });
		assert.equal(srv.requests.length, 2);
		assert.equal(srv.requests[1]!.headers.range, `bytes=${cut}-`);
		assert.ok(findWhisperModel(dir));
		assert.deepEqual(readdirSync(base), ["whisper-base"]);
	} finally {
		srv.close();
	}
});

test("download: a server that ignores Range (plain 200) still yields a correct install", async () => {
	const { data, sha } = whisperArchive();
	let first = true;
	const srv = await serve((_q, res) => {
		if (first) {
			first = false;
			res.writeHead(200, { "content-length": data.length });
			res.write(data.subarray(0, 1000));
			setTimeout(() => res.destroy(), 20);
			return;
		}
		sendAll(res, data);
	});
	try {
		const dir = join(tmp(), "whisper-base");
		await assert.rejects(ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url, sha256: sha }));
		await ensureWhisperDownloaded(dir, () => {}, undefined, { url: srv.url, sha256: sha });
		assert.ok(findWhisperModel(dir));
	} finally {
		srv.close();
	}
});
