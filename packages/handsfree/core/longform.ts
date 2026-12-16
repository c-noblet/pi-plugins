/**
 * Long-form reading (`/say`): one Speaker job of many chunks, started and watched from outside the voice loop.
 * Adds what a minutes-long read needs on top of the Speaker: footer progress, cancel (leaving a valid WAV prefix),
 * an optional WAV copy written incrementally, and an RSS watch with a configurable warning threshold.
 * Platform-free: the WAV sink, memory probe and UI hooks are injected.
 */
import type { Clock, SpeakChunk, Speaker, Unsubscribe } from "./types.ts";

export interface PcmSink {
	append(pcm: Uint8Array, sampleRate: number): void;
	/** Returns the PCM bytes written. */
	close(): number;
}

export interface LongFormDeps {
	speaker: Speaker;
	clock: Clock;
	/** Resident set size in MB. */
	rssMb(): number;
	/** Warn (once per read) when RSS exceeds this many MB. */
	warnRssMb(): number;
	notify(message: string, level?: "info" | "warning" | "error"): void;
	/** Footer text; undefined clears it. */
	setProgress(text: string | undefined): void;
	/** Opens the WAV file for a request that asked for one (the file is created on the first audio). */
	openWav?(path: string): PcmSink;
}

export interface LongFormRequest {
	chunks: SpeakChunk[];
	/** Write a WAV copy here. */
	wavPath?: string;
	/** Play through the speakers (default true); false = synthesize to the WAV only. */
	play?: boolean;
	/** What is being read, for messages ("last reply", "notes.md"). */
	label: string;
}

export interface LongFormReport {
	label: string;
	chunks: number;
	chunksDone: number;
	audioSeconds: number;
	wallSeconds: number;
	rssStartMb: number;
	rssEndMb: number;
	rssPeakMb: number;
	wavPath?: string;
	outcome: "finished" | "cancelled" | "preempted" | "error";
}

export interface LongForm {
	readonly active: boolean;
	/** One-line progress of the running read (undefined when idle). */
	progress(): string | undefined;
	start(req: LongFormRequest): { ok: true } | { ok: false; reason: string };
	/** Stops audio and synthesis and closes the WAV (valid prefix). Returns false when nothing was running. */
	cancel(): boolean;
	/** Another job is about to use the Speaker: end the read quietly. */
	preempt(): void;
	last(): LongFormReport | undefined;
	dispose(): void;
}

/** Job ids of long reads live far above the controller's counter so neither side mistakes the other's events. */
const FIRST_JOB_ID = 1_000_000_000;

interface Active {
	id: number;
	req: LongFormRequest;
	sink?: PcmSink;
	sinkError?: string;
	startedAt: number;
	rssStart: number;
	rssPeak: number;
	warned: boolean;
	done: number;
	bytes: number;
	rate: number;
}

export function createLongForm(deps: LongFormDeps): LongForm {
	let nextId = FIRST_JOB_ID;
	let cur: Active | undefined;
	let lastReport: LongFormReport | undefined;

	const fmtSecs = (s: number): string => (s >= 90 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${s.toFixed(1)} s`);

	function line(a: Active): string {
		const total = a.req.chunks.length;
		const pct = Math.round((a.done / total) * 100);
		return `🔊 reading ${a.req.label}: ${a.done}/${total} (${pct}%) - /say stop`;
	}

	function finish(a: Active, outcome: LongFormReport["outcome"]): LongFormReport {
		cur = undefined;
		deps.setProgress(undefined);
		let closeError: string | undefined;
		try {
			a.sink?.close();
		} catch (e) {
			closeError = e instanceof Error ? e.message : String(e);
		}
		const rssEnd = deps.rssMb();
		const report: LongFormReport = {
			label: a.req.label,
			chunks: a.req.chunks.length,
			chunksDone: a.done,
			audioSeconds: a.rate > 0 ? a.bytes / 2 / a.rate : 0,
			wallSeconds: (deps.clock.now() - a.startedAt) / 1000,
			rssStartMb: a.rssStart,
			rssEndMb: rssEnd,
			rssPeakMb: Math.max(a.rssPeak, rssEnd),
			wavPath: a.req.wavPath,
			outcome,
		};
		lastReport = report;
		if (closeError) deps.notify(`handsfree: could not finish the WAV file (${closeError})`, "warning");
		return report;
	}

	function summary(r: LongFormReport, verb: string): string {
		const wav = r.wavPath ? `; WAV ${r.audioSeconds > 0 ? `${fmtSecs(r.audioSeconds)} ` : ""}${r.wavPath}` : "";
		return `handsfree: ${verb} (${r.chunksDone}/${r.chunks} chunks, ${fmtSecs(r.audioSeconds)} of audio in ${fmtSecs(r.wallSeconds)}; RSS ${r.rssStartMb} -> ${r.rssEndMb} MB, peak ${r.rssPeakMb} MB${wav})`;
	}

	const off: Unsubscribe = deps.speaker.subscribe((e) => {
		const a = cur;
		if (!a || e.jobId !== a.id) return;
		switch (e.type) {
			case "started":
				deps.setProgress(line(a));
				return;
			case "chunk-done": {
				a.done = e.index + 1;
				const rss = deps.rssMb();
				a.rssPeak = Math.max(a.rssPeak, rss);
				if (!a.warned && rss > deps.warnRssMb()) {
					a.warned = true;
					deps.notify(`handsfree: memory is high during the long read (RSS ${rss} MB, warning threshold ${deps.warnRssMb()} MB); /say stop cancels it`, "warning");
				}
				deps.setProgress(line(a));
				return;
			}
			case "finished": {
				const r = finish(a, a.sinkError ? "error" : "finished");
				deps.notify(summary(r, a.sinkError ? `read of ${a.req.label} ended: ${a.sinkError}` : `finished reading ${a.req.label}`), a.sinkError ? "warning" : "info");
				return;
			}
			case "error": {
				const r = finish(a, "error");
				deps.notify(`${e.message}; ${summary(r, `read of ${a.req.label} stopped`).replace(/^handsfree: /, "")}`, "error");
				return;
			}
		}
	});

	function cancel(): boolean {
		const a = cur;
		if (!a) return false;
		deps.speaker.cancel();
		const r = finish(a, "cancelled");
		deps.notify(summary(r, `stopped reading ${a.req.label}`));
		return true;
	}

	return {
		get active() {
			return cur !== undefined;
		},
		progress: () => (cur ? line(cur) : undefined),
		start(req) {
			if (cur) return { ok: false, reason: `already reading ${cur.req.label} (${line(cur)})` };
			if (req.chunks.length === 0) return { ok: false, reason: "nothing speakable in the text" };
			const play = req.play !== false;
			if (!play && !req.wavPath) return { ok: false, reason: "nothing to do: playback is off and no WAV path was given" };
			let sink: PcmSink | undefined;
			if (req.wavPath) {
				if (!deps.openWav) return { ok: false, reason: "WAV output is not available here" };
				try {
					sink = deps.openWav(req.wavPath);
				} catch (err) {
					return { ok: false, reason: err instanceof Error ? err.message : String(err) };
				}
			}
			const rss = deps.rssMb();
			const a: Active = { id: nextId++, req, sink, startedAt: deps.clock.now(), rssStart: rss, rssPeak: rss, warned: false, done: 0, bytes: 0, rate: 0 };
			cur = a;
			deps.setProgress(line(a));
			deps.speaker.speak({
				id: a.id,
				chunks: req.chunks,
				output: {
					play,
					tap: (pcm, rate) => {
						a.rate = rate;
						a.bytes += pcm.length;
						if (!a.sink || a.sinkError) return;
						try {
							a.sink.append(pcm, rate);
						} catch (err) {
							// Disk full / bad path: keep reading aloud if it is playing, but say the file is incomplete.
							a.sinkError = `WAV writing failed (${err instanceof Error ? err.message : String(err)})`;
							deps.notify(`handsfree: ${a.sinkError}; the file holds what was written before`, "warning");
							// Rendering without playback has no other purpose: stop instead of synthesizing into the void.
							if (!play) queueMicrotask(() => void (cur === a && cancel()));
						}
					},
				},
			});
			return { ok: true };
		},
		cancel,
		preempt() {
			const a = cur;
			if (!a) return;
			const r = finish(a, "preempted");
			deps.notify(summary(r, `reading ${a.req.label} ended: a spoken reply took over`), "warning");
		},
		last: () => lastReport,
		dispose() {
			off();
			const a = cur;
			if (!a) return;
			deps.speaker.cancel();
			finish(a, "cancelled");
		},
	};
}
