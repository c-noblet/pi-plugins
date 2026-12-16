/**
 * Incremental mono s16le WAV file writer. The RIFF/data sizes in the header are rewritten after every append, so
 * the file is a valid, playable WAV at any moment (a cancelled or crashed long read leaves a valid prefix).
 * The file is created exclusively (O_EXCL, mode 0600) when the writer is created: an existing file, a symlink
 * (even a dangling one) or a race with another creator makes `createWavWriter` throw `WavFileExistsError` and
 * nothing is ever overwritten or followed. The header gets its real sample rate with the first append.
 */
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

export class WavFileExistsError extends Error {
	readonly path: string;
	constructor(path: string) {
		super(`${path} already exists (file exists); pick another path, nothing is overwritten`);
		this.path = path;
	}
}

const PLACEHOLDER_RATE = 16000;

const HEADER_BYTES = 44;

export function wavHeader(sampleRate: number, dataBytes: number): Buffer {
	const h = Buffer.alloc(HEADER_BYTES);
	h.write("RIFF", 0, "ascii");
	h.writeUInt32LE(Math.min(0xffffffff, 36 + dataBytes), 4);
	h.write("WAVEfmt ", 8, "ascii");
	h.writeUInt32LE(16, 16); // fmt chunk size
	h.writeUInt16LE(1, 20); // PCM
	h.writeUInt16LE(1, 22); // mono
	h.writeUInt32LE(sampleRate, 24);
	h.writeUInt32LE(sampleRate * 2, 28); // byte rate
	h.writeUInt16LE(2, 32); // block align
	h.writeUInt16LE(16, 34); // bits per sample
	h.write("data", 36, "ascii");
	h.writeUInt32LE(Math.min(0xffffffff, dataBytes), 40);
	return h;
}

export interface WavWriter {
	readonly path: string;
	/** Bytes of PCM written so far. */
	readonly dataBytes: number;
	append(pcm: Uint8Array, sampleRate: number): void;
	/** Flushes and closes; safe to call twice. Returns the PCM bytes written. */
	close(): number;
}

export function createWavWriter(path: string): WavWriter {
	let fd: number;
	try {
		fd = openSync(path, "wx", 0o600);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new WavFileExistsError(path);
		throw err;
	}
	writeSync(fd, wavHeader(PLACEHOLDER_RATE, 0), 0, HEADER_BYTES, 0);
	let rate = 0;
	let bytes = 0;
	let closed = false;
	const sizes = (): void => {
		const h = wavHeader(rate, bytes);
		writeSync(fd, h.subarray(4, 8), 0, 4, 4);
		writeSync(fd, h.subarray(40, 44), 0, 4, 40);
	};
	return {
		path,
		get dataBytes() {
			return bytes;
		},
		append(pcm, sampleRate) {
			if (closed || pcm.length === 0) return;
			if (rate === 0) {
				rate = sampleRate;
				writeSync(fd, wavHeader(rate, 0), 0, HEADER_BYTES, 0);
			}
			if (sampleRate !== rate) throw new Error(`wav writer: sample rate changed mid-file (${rate} -> ${sampleRate})`);
			writeSync(fd, pcm, 0, pcm.length, HEADER_BYTES + bytes);
			bytes += pcm.length;
			sizes();
		},
		close() {
			if (closed) return bytes;
			closed = true;
			try {
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			return bytes;
		},
	};
}
