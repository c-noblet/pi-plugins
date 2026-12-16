import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { MicStream } from "../adapters/desktop/listener.ts";
import type { SttEngine, SttResult } from "../adapters/desktop/stt-engine.ts";

export class FakeMic extends EventEmitter implements MicStream {
	stopped = 0;
	stop(): void {
		this.stopped++;
	}
	/** Emits `ms` of constant-amplitude 16 kHz Int16 audio in 100 ms chunks. */
	speak(ms: number, amp = 6000): void {
		if (amp > 0) this.emit("speech"); // what Silero does when it hears speech
		pcmChunks(ms, amp).forEach((c) => this.emit("data", c));
	}
	silenceFrames(ms: number): void {
		this.speak(ms, 0);
	}
}

export function pcmChunks(ms: number, amp: number): Buffer[] {
	const out: Buffer[] = [];
	for (let t = 0; t < ms; t += 100) {
		const b = Buffer.alloc(3200);
		for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 ? amp : -amp, i * 2);
		out.push(b);
	}
	return out;
}

export class FakeStt implements SttEngine {
	calls: number[] = [];
	result: SttResult | Error;
	constructor(result: SttResult | Error = { text: "hello world", language: "en" }) {
		this.result = result;
	}
	async recognize(samples: Float32Array): Promise<SttResult> {
		this.calls.push(samples.length);
		if (this.result instanceof Error) throw this.result;
		return this.result;
	}
}

/** Minimal PCM16 mono WAV reader (walks chunks). Returns the Int16 payload as a Buffer + the rate. */
export function readWav(path: string): { pcm: Buffer; sampleRate: number } {
	const b = readFileSync(path);
	let off = 12;
	let rate = 16000;
	while (off + 8 <= b.length) {
		const id = b.toString("ascii", off, off + 4);
		const size = b.readUInt32LE(off + 4);
		if (id === "fmt ") rate = b.readUInt32LE(off + 12);
		if (id === "data") return { pcm: b.subarray(off + 8, off + 8 + size), sampleRate: rate };
		off += 8 + size + (size % 2);
	}
	throw new Error("no data chunk");
}
