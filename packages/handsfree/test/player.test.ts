import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { detectPlayer, floatToS16le, silenceS16le, startPlayer, streamingWavHeader, type ChildLike } from "../adapters/desktop/player.ts";

const onPath = (...names: string[]) => (p: string) => names.some((n) => p === `/bin/${n}`);

test("detectPlayer: preference order paplay > pw-play > aplay > ffplay", () => {
	const all = ["ffplay", "aplay", "pw-play", "paplay"];
	assert.equal(detectPlayer({ path: "/bin", exists: onPath(...all) })?.name, "paplay");
	assert.equal(detectPlayer({ path: "/bin", exists: onPath("ffplay", "aplay", "pw-play") })?.name, "pw-play");
	assert.equal(detectPlayer({ path: "/bin", exists: onPath("ffplay", "aplay") })?.name, "aplay");
	assert.equal(detectPlayer({ path: "/bin", exists: onPath("ffplay") })?.name, "ffplay");
	assert.equal(detectPlayer({ path: "/bin", exists: onPath() }), undefined);
	assert.equal(detectPlayer({ path: "", exists: () => true }), undefined);
});

test("detectPlayer: forced player, searched along the whole PATH", () => {
	assert.equal(detectPlayer({ path: "/bin", forced: "aplay", exists: onPath("paplay", "aplay") })?.name, "aplay");
	assert.equal(detectPlayer({ path: "/bin", forced: "aplay", exists: onPath("paplay") }), undefined);
	assert.equal(detectPlayer({ path: "/bin", forced: "mpv", exists: () => true }), undefined);
	const p = detectPlayer({ path: "/nope:/usr/bin", exists: (x) => x === "/usr/bin/aplay" });
	assert.equal(p?.cmd, "/usr/bin/aplay");
});

test("player args carry the sample rate; only pw-play needs a WAV header", () => {
	const mk = (n: string) => detectPlayer({ path: "/bin", forced: n, exists: () => true })!;
	assert.ok(mk("paplay").args(44100).includes("--rate=44100"));
	assert.ok(mk("aplay").args(44100).includes("44100"));
	assert.ok(mk("ffplay").args(24000).includes("24000"));
	assert.deepEqual(
		["paplay", "pw-play", "aplay", "ffplay"].map((n) => mk(n).wavHeader),
		[false, true, false, false],
	);
});

test("streaming WAV header and PCM conversion", () => {
	const h = streamingWavHeader(44100);
	assert.equal(h.length, 44);
	assert.equal(h.toString("ascii", 0, 4), "RIFF");
	assert.equal(h.readUInt32LE(24), 44100);
	assert.equal(h.readUInt32LE(40), 0xffffffff);
	const b = floatToS16le(new Float32Array([0, 1, -1, 2, -2, 0.5]));
	assert.deepEqual([0, 2, 4, 6, 8, 10].map((o) => b.readInt16LE(o)), [0, 32767, -32768, 32767, -32768, 16384]);
	assert.equal(silenceS16le(300, 44100).length, 13230 * 2);
});

class FakeChild extends EventEmitter {
	written: Buffer[] = [];
	signals: string[] = [];
	stdinEnded = false;
	stdinDestroyed = false;
	stderr = new EventEmitter();
	stdin = {
		write: (b: Buffer) => (this.written.push(b), true),
		end: () => void (this.stdinEnded = true),
		destroy: () => void (this.stdinDestroyed = true),
		on: () => undefined,
	};
	kill(sig?: NodeJS.Signals): boolean {
		this.signals.push(sig ?? "SIGTERM");
		return true;
	}
}
const asChild = (c: FakeChild) => c as unknown as ChildLike;
const spec = (name: string) => detectPlayer({ path: "/bin", forced: name, exists: () => true })!;

test("startPlayer: raw players get PCM only; pw-play gets the WAV header first; end() closes stdin", async () => {
	const raw = new FakeChild();
	const p = startPlayer(spec("aplay"), 44100, () => asChild(raw));
	p.write(Buffer.from([1, 2]));
	p.end();
	assert.deepEqual(raw.written, [Buffer.from([1, 2])]);
	assert.ok(raw.stdinEnded);
	raw.emit("close", 0, null);
	assert.deepEqual(await p.closed, { ok: true });

	const wav = new FakeChild();
	const q = startPlayer(spec("pw-play"), 44100, () => asChild(wav));
	q.write(Buffer.from([9]));
	assert.equal(wav.written[0]!.length, 44);
	assert.deepEqual(wav.written[1], Buffer.from([9]));
});

test("startPlayer: kill = SIGTERM + stdin destroyed, resolves ok, writes after kill are dropped", async () => {
	const c = new FakeChild();
	const p = startPlayer(spec("aplay"), 44100, () => asChild(c));
	p.kill();
	assert.deepEqual(c.signals, ["SIGTERM"]);
	assert.ok(c.stdinDestroyed);
	p.write(Buffer.from([1]));
	assert.equal(c.written.length, 0);
	c.emit("close", null, "SIGTERM");
	assert.deepEqual(await p.closed, { ok: true });
});

test("startPlayer: escalates to SIGKILL when the player ignores SIGTERM", async () => {
	const c = new FakeChild();
	const p = startPlayer(spec("aplay"), 44100, () => asChild(c), { killGraceMs: 10 });
	p.kill();
	await new Promise((r) => setTimeout(r, 40));
	assert.deepEqual(c.signals, ["SIGTERM", "SIGKILL"]);
	c.emit("close", null, "SIGKILL");
	await p.closed;
});

test("startPlayer: no SIGKILL once the player exited after SIGTERM", async () => {
	const c = new FakeChild();
	const p = startPlayer(spec("aplay"), 44100, () => asChild(c), { killGraceMs: 10 });
	p.kill();
	c.emit("close", null, "SIGTERM");
	await p.closed;
	await new Promise((r) => setTimeout(r, 30));
	assert.deepEqual(c.signals, ["SIGTERM"]);
});

test("startPlayer: unexpected exit reports an error with stderr; spawn failure too", async () => {
	const c = new FakeChild();
	const p = startPlayer(spec("paplay"), 44100, () => asChild(c));
	c.stderr.emit("data", Buffer.from("Connection refused\n"));
	c.emit("close", 1, null);
	const r = await p.closed;
	assert.equal(r.ok, false);
	assert.match(r.error!, /paplay exited with code 1: Connection refused/);

	const bad = startPlayer(spec("paplay"), 44100, () => {
		throw new Error("ENOENT");
	});
	assert.match((await bad.closed).error!, /ENOENT/);

	const e = new FakeChild();
	const p2 = startPlayer(spec("aplay"), 44100, () => asChild(e));
	e.emit("error", new Error("spawn aplay ENOENT"));
	assert.equal((await p2.closed).ok, false);
});
