import { test } from "node:test";
import assert from "node:assert/strict";
import { createLongForm, type PcmSink } from "../core/longform.ts";
import type { SpeakChunk } from "../core/types.ts";
import { FakeClock, FakeSpeaker } from "./fakes.ts";

const chunks = (n: number): SpeakChunk[] => Array.from({ length: n }, (_, i) => ({ text: `sentence ${i}.`, language: "en", ...(i < n - 1 ? { pauseAfterMs: 300 } : {}) }));

class FakeSink implements PcmSink {
	blocks: { len: number; rate: number }[] = [];
	closed = 0;
	failAfter = Infinity;
	append(pcm: Uint8Array, rate: number): void {
		if (this.blocks.length >= this.failAfter) throw new Error("disk full");
		this.blocks.push({ len: pcm.length, rate });
	}
	close(): number {
		this.closed++;
		return this.blocks.reduce((n, b) => n + b.len, 0);
	}
}

function rig(o: { warn?: number } = {}) {
	const speaker = new FakeSpeaker();
	const clock = new FakeClock();
	const notes: { m: string; level?: string }[] = [];
	const progress: (string | undefined)[] = [];
	const sinks: Record<string, FakeSink> = {};
	let rss = 400;
	const lf = createLongForm({
		speaker,
		clock,
		rssMb: () => rss,
		warnRssMb: () => o.warn ?? 2000,
		notify: (m, level) => notes.push({ m, level }),
		setProgress: (t) => progress.push(t),
		openWav: (path) => (sinks[path] = new FakeSink()),
	});
	return { lf, speaker, clock, notes, progress, sinks, setRss: (v: number) => void (rss = v) };
}
const tapOf = (r: ReturnType<typeof rig>) => r.speaker.last.output!.tap!;

test("start sends one job with every chunk; progress follows chunk-done; finished reports and clears the footer", () => {
	const r = rig();
	assert.deepEqual(r.lf.start({ chunks: chunks(4), label: "last reply" }), { ok: true });
	assert.equal(r.lf.active, true);
	assert.equal(r.speaker.jobs.length, 1);
	assert.equal(r.speaker.last.chunks.length, 4);
	assert.equal(r.speaker.last.output!.play, true);
	const id = r.speaker.last.id;
	assert.match(r.progress.at(-1)!, /0\/4 \(0%\)/);
	r.speaker.emit({ type: "started", jobId: id });
	r.speaker.emit({ type: "chunk-done", jobId: id, index: 0 });
	assert.match(r.progress.at(-1)!, /reading last reply: 1\/4 \(25%\)/);
	assert.match(r.lf.progress()!, /1\/4/);
	r.clock.advance(5000);
	tapOf(r)(new Uint8Array(32000), 16000); // 1 s
	r.speaker.emit({ type: "finished", jobId: id });
	assert.equal(r.lf.active, false);
	assert.equal(r.progress.at(-1), undefined);
	assert.match(r.notes.at(-1)!.m, /finished reading last reply.*1\.0 s of audio in 5\.0 s; RSS 400 -> 400 MB, peak 400 MB/);
	assert.equal(r.lf.last()!.outcome, "finished");
});

test("events of other jobs (the voice loop's) are ignored; a second start while reading is refused", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(2), label: "x" });
	r.speaker.emit({ type: "chunk-done", jobId: 7, index: 0 });
	r.speaker.emit({ type: "finished", jobId: 7 });
	assert.equal(r.lf.active, true);
	const again = r.lf.start({ chunks: chunks(2), label: "y" });
	assert.equal(again.ok, false);
	assert.match((again as { reason: string }).reason, /already reading x/);
	assert.equal(r.speaker.jobs.length, 1);
});

test("job ids do not collide with the controller's small counter", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(1), label: "x" });
	assert.ok(r.speaker.last.id >= 1_000_000_000);
});

test("cancel stops the speaker once, closes the WAV, clears the footer and reports the partial read", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(10), label: "notes.md", wavPath: "/tmp/a.wav", play: true });
	tapOf(r)(new Uint8Array(16000), 16000);
	r.speaker.emit({ type: "chunk-done", jobId: r.speaker.last.id, index: 2 });
	assert.equal(r.lf.cancel(), true);
	assert.equal(r.speaker.cancels, 1);
	assert.equal(r.sinks["/tmp/a.wav"]!.closed, 1);
	assert.equal(r.progress.at(-1), undefined);
	assert.match(r.notes.at(-1)!.m, /stopped reading notes\.md \(3\/10 chunks.*WAV .*\/tmp\/a\.wav/);
	assert.equal(r.lf.active, false);
	assert.equal(r.lf.cancel(), false, "nothing left to cancel");
	assert.equal(r.speaker.cancels, 1);
	// late events of the cancelled job do nothing
	r.speaker.emit({ type: "finished", jobId: r.speaker.jobs[0]!.id });
	assert.equal(r.notes.length, 1);
});

test("the tap feeds the WAV sink; --wav alone renders silently (play=false)", () => {
	const r = rig();
	assert.deepEqual(r.lf.start({ chunks: chunks(2), label: "x", wavPath: "/tmp/b.wav", play: false }), { ok: true });
	assert.equal(r.speaker.last.output!.play, false);
	tapOf(r)(new Uint8Array(100), 24000);
	tapOf(r)(new Uint8Array(50), 24000);
	assert.deepEqual(r.sinks["/tmp/b.wav"]!.blocks, [{ len: 100, rate: 24000 }, { len: 50, rate: 24000 }]);
	r.speaker.emit({ type: "finished", jobId: r.speaker.last.id });
	assert.equal(r.sinks["/tmp/b.wav"]!.closed, 1);
	assert.match(r.notes.at(-1)!.m, /WAV .*\/tmp\/b\.wav/);
});

test("refuses empty text and a read with neither playback nor WAV", () => {
	const r = rig();
	assert.equal(r.lf.start({ chunks: [], label: "x" }).ok, false);
	assert.equal(r.lf.start({ chunks: chunks(1), label: "x", play: false }).ok, false);
	assert.equal(r.speaker.jobs.length, 0);
	assert.equal(r.lf.active, false);
});

test("speaker error: sink closed, one error notice that keeps the partial info", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(3), label: "x", wavPath: "/tmp/c.wav" });
	tapOf(r)(new Uint8Array(64), 8000);
	r.speaker.emit({ type: "error", jobId: r.speaker.last.id, message: "handsfree: audio playback failed (boom)" });
	assert.equal(r.lf.active, false);
	assert.equal(r.sinks["/tmp/c.wav"]!.closed, 1);
	assert.equal(r.notes.at(-1)!.level, "error");
	assert.match(r.notes.at(-1)!.m, /audio playback failed \(boom\); read of x stopped/);
});

test("memory warning: once per read, only above the configurable threshold; report keeps start/end/peak", () => {
	const r = rig({ warn: 1000 });
	r.lf.start({ chunks: chunks(5), label: "x" });
	const id = r.speaker.last.id;
	r.setRss(900);
	r.speaker.emit({ type: "chunk-done", jobId: id, index: 0 });
	assert.equal(r.notes.length, 0);
	r.setRss(1200);
	r.speaker.emit({ type: "chunk-done", jobId: id, index: 1 });
	r.setRss(1500);
	r.speaker.emit({ type: "chunk-done", jobId: id, index: 2 });
	r.setRss(1100);
	r.speaker.emit({ type: "finished", jobId: id });
	const warnings = r.notes.filter((n) => n.level === "warning");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0]!.m, /RSS 1200 MB, warning threshold 1000 MB/);
	const rep = r.lf.last()!;
	assert.deepEqual([rep.rssStartMb, rep.rssEndMb, rep.rssPeakMb], [400, 1100, 1500]);
});

test("WAV write failure while playing: reading goes on, one warning, final notice says the file is incomplete", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(3), label: "x", wavPath: "/tmp/d.wav" });
	r.sinks["/tmp/d.wav"]!.failAfter = 1;
	tapOf(r)(new Uint8Array(10), 8000);
	tapOf(r)(new Uint8Array(10), 8000); // throws inside the sink
	tapOf(r)(new Uint8Array(10), 8000); // not retried
	assert.equal(r.lf.active, true);
	assert.equal(r.notes.filter((n) => /WAV writing failed/.test(n.m)).length, 1);
	r.speaker.emit({ type: "finished", jobId: r.speaker.last.id });
	assert.match(r.notes.at(-1)!.m, /ended: WAV writing failed/);
	assert.equal(r.lf.last()!.outcome, "error");
});

test("WAV write failure in render-only mode stops the synthesis", async () => {
	const r = rig();
	r.lf.start({ chunks: chunks(3), label: "x", wavPath: "/tmp/e.wav", play: false });
	r.sinks["/tmp/e.wav"]!.failAfter = 0;
	tapOf(r)(new Uint8Array(10), 8000);
	await Promise.resolve();
	assert.equal(r.lf.active, false);
	assert.equal(r.speaker.cancels, 1);
});

test("preempt ends the read without cancelling the speaker (the new job replaces it) and closes the WAV", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(3), label: "x", wavPath: "/tmp/f.wav" });
	r.lf.preempt();
	assert.equal(r.lf.active, false);
	assert.equal(r.speaker.cancels, 0);
	assert.equal(r.sinks["/tmp/f.wav"]!.closed, 1);
	assert.match(r.notes.at(-1)!.m, /a spoken reply took over/);
	r.lf.preempt(); // no-op
	assert.equal(r.notes.length, 1);
});

test("dispose cancels a running read quietly", () => {
	const r = rig();
	r.lf.start({ chunks: chunks(3), label: "x", wavPath: "/tmp/g.wav" });
	r.lf.dispose();
	assert.equal(r.speaker.cancels, 1);
	assert.equal(r.sinks["/tmp/g.wav"]!.closed, 1);
	assert.equal(r.notes.length, 0);
});

test("start refuses with the writer's error when the WAV cannot be created exclusively; nothing starts", () => {
	const r = rig();
	const lf = createLongForm({
		speaker: r.speaker,
		clock: r.clock,
		rssMb: () => 1,
		warnRssMb: () => 2000,
		notify: () => {},
		setProgress: () => {},
		openWav: (path) => {
			throw new Error(`${path} already exists (file exists)`);
		},
	});
	const res = lf.start({ chunks: chunks(2), wavPath: "/x/o.wav", play: false, label: "t" });
	assert.equal(res.ok, false);
	assert.match((res as { reason: string }).reason, /file exists/);
	assert.equal(lf.active, false);
	assert.equal(r.speaker.jobs.length, 0);
});
