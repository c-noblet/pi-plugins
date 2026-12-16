/**
 * Echo gate: the mic and the speaker are never active at once, and the mic
 * stays closed for a short tail after playback ends (reverberation).
 * Pure bookkeeping over an injected `now`; no timers.
 */

export interface EchoGateOptions {
	now: () => number;
	/** Mic stays closed this long after the speaker stops. */
	tailMs: number;
}

interface Interval {
	start: number;
	/** `undefined` while playback is still active. */
	end: number | undefined;
}

export class EchoGate {
	private readonly now: () => number;
	private tailMs: number;
	private intervals: Interval[] = [];

	constructor(opts: EchoGateOptions) {
		this.now = opts.now;
		this.tailMs = Math.max(0, opts.tailMs);
	}

	setTailMs(ms: number): void {
		this.tailMs = Math.max(0, ms);
	}

	get speakerActive(): boolean {
		return this.intervals.some((i) => i.end === undefined);
	}

	/** Call when playback is requested (conservative: synthesis lead time counts as active). */
	speakerStarted(): void {
		if (!this.speakerActive) this.intervals.push({ start: this.now(), end: undefined });
	}

	/** Call on finished / cancelled / error. Idempotent. */
	speakerStopped(): void {
		const open = this.intervals.find((i) => i.end === undefined);
		if (open) open.end = this.now();
		this.prune();
	}

	/**
	 * Earliest time the mic may open: `null` while the speaker is active
	 * (unknown), otherwise a timestamp >= now (now itself when no tail is pending).
	 */
	micMayOpenAt(): number | null {
		if (this.speakerActive) return null;
		const t = this.now();
		let at = t;
		for (const i of this.intervals) if (i.end !== undefined) at = Math.max(at, i.end + this.tailMs);
		return at;
	}

	/** True when a capture over [start, end] overlapped playback or its tail: discard its transcript. */
	captureTainted(start: number, end: number): boolean {
		return this.intervals.some((i) => {
			const iEnd = i.end === undefined ? Number.POSITIVE_INFINITY : i.end + this.tailMs;
			return start < iEnd && end > i.start;
		});
	}

	private prune(): void {
		// Keep a bounded history; old intervals can no longer overlap a live capture.
		if (this.intervals.length > 32) this.intervals = this.intervals.slice(-16);
	}
}
