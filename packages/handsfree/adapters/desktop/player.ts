/**
 * System audio player for the desktop Speaker: detects a CLI player on PATH and streams PCM into its stdin.
 *
 * Players (first found wins): paplay (PulseAudio / pipewire-pulse), pw-play (PipeWire), aplay (ALSA),
 * ffplay (ffmpeg). `HANDSFREE_PLAYER=<name>` forces one. Raw s16le mono is used everywhere except pw-play,
 * which cannot read raw from stdin and gets a WAV header with an unknown (0xFFFFFFFF) length instead.
 * Everything process-related is injected (`spawn`, `exists`) so the logic is tested with fakes.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export interface PlayerSpec {
	name: string;
	cmd: string;
	args(sampleRate: number): string[];
	/** Prepend a streaming WAV header instead of sending raw s16le. */
	wavHeader: boolean;
}

const KNOWN: Omit<PlayerSpec, "cmd">[] = [
	{ name: "paplay", wavHeader: false, args: (r) => ["--raw", `--rate=${r}`, "--channels=1", "--format=s16le"] },
	{ name: "pw-play", wavHeader: true, args: () => ["-"] },
	{ name: "aplay", wavHeader: false, args: (r) => ["-q", "-t", "raw", "-f", "S16_LE", "-r", String(r), "-c", "1", "-"] },
	{
		name: "ffplay",
		wavHeader: false,
		args: (r) => ["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", String(r), "-i", "-"],
	},
];

export const PLAYER_NAMES = KNOWN.map((p) => p.name);

export const NO_PLAYER_MESSAGE =
	"handsfree: no audio player found. Install one of: paplay (pulseaudio-utils), pw-play (pipewire-bin), aplay (alsa-utils), ffplay (ffmpeg) - or set HANDSFREE_PLAYER to its name.";

const isExecutable = (p: string): boolean => {
	try {
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

/** First available player (or the forced one when `forced` names a known player that exists). */
export function detectPlayer(
	opts: { path?: string; forced?: string; exists?: (p: string) => boolean } = {},
): PlayerSpec | undefined {
	const dirs = (opts.path ?? process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const exists = opts.exists ?? isExecutable;
	const find = (name: string): string | undefined => dirs.map((d) => join(d, name)).find(exists);
	const candidates = opts.forced ? KNOWN.filter((p) => p.name === opts.forced) : KNOWN;
	for (const k of candidates) {
		const cmd = find(k.name);
		if (cmd) return { ...k, cmd };
	}
	return undefined;
}

/** 44-byte WAV header for a stream of unknown length (readers treat 0xFFFFFFFF as "until EOF"). */
export function streamingWavHeader(sampleRate: number): Buffer {
	const h = Buffer.alloc(44);
	h.write("RIFF", 0);
	h.writeUInt32LE(0xffffffff, 4);
	h.write("WAVEfmt ", 8);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); // PCM
	h.writeUInt16LE(1, 22); // mono
	h.writeUInt32LE(sampleRate, 24);
	h.writeUInt32LE(sampleRate * 2, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(0xffffffff, 40);
	return h;
}

export function floatToS16le(samples: Float32Array): Buffer {
	const b = Buffer.alloc(samples.length * 2);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]!));
		b.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
	}
	return b;
}

export function silenceS16le(ms: number, sampleRate: number): Buffer {
	return Buffer.alloc(Math.round((ms / 1000) * sampleRate) * 2);
}

// ---------------------------------------------------------------- process wrapper

/** The slice of ChildProcess the wrapper needs (so tests can fake it). */
export interface ChildLike {
	stdin: { write(b: Buffer): boolean; end(): void; destroy(): void; on(ev: "error", h: (e: Error) => void): unknown } | null;
	stderr: { on(ev: "data", h: (b: Buffer) => void): unknown } | null;
	on(ev: "close", h: (code: number | null, signal: string | null) => void): unknown;
	on(ev: "error", h: (e: Error) => void): unknown;
	kill(signal?: NodeJS.Signals): boolean;
}
export type SpawnFn = (cmd: string, args: string[]) => ChildLike;

export const realSpawn: SpawnFn = (cmd, args) => nodeSpawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });

export interface PlayerResult {
	ok: boolean;
	/** Set when `ok` is false. */
	error?: string;
}

export interface PlayerProcess {
	readonly spec: PlayerSpec;
	/** Queue PCM (s16le mono) for playback. */
	write(pcm: Buffer): void;
	/** No more audio: the player exits when it has played everything. */
	end(): void;
	/** Stop audibly now (SIGTERM, SIGKILL after `killGraceMs`). Resolves `closed` with ok:true. */
	kill(): void;
	/** Resolves once when the process is gone. Never rejects. */
	readonly closed: Promise<PlayerResult>;
}

export function startPlayer(
	spec: PlayerSpec,
	sampleRate: number,
	spawn: SpawnFn = realSpawn,
	opts: { killGraceMs?: number } = {},
): PlayerProcess {
	const grace = opts.killGraceMs ?? 250;
	let child: ChildLike;
	let killed = false;
	let ended = false;
	let stderrTail = "";
	let resolveClosed!: (r: PlayerResult) => void;
	let done = false;
	const closed = new Promise<PlayerResult>((r) => (resolveClosed = r));
	const finish = (r: PlayerResult): void => {
		if (done) return;
		done = true;
		resolveClosed(r);
	};
	try {
		child = spawn(spec.cmd, spec.args(sampleRate));
	} catch (e) {
		finish({ ok: false, error: `${spec.name}: ${(e as Error).message}` });
		return { spec, write() {}, end() {}, kill() {}, closed };
	}
	child.stderr?.on("data", (b) => (stderrTail = (stderrTail + b.toString()).slice(-300)));
	child.stdin?.on("error", () => {
		// EPIPE after the player died/was killed: the `close` event reports the real outcome.
	});
	child.on("error", (e) => finish({ ok: false, error: `${spec.name}: ${e.message}` }));
	child.on("close", (code, signal) => {
		if (killed || (code === 0 && signal === null)) return finish({ ok: true });
		// A player that dies before we finished writing (sound server gone, no device) is an error.
		finish({ ok: false, error: `${spec.name} exited ${signal ?? `with code ${code}`}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ""}` });
	});
	let headerSent = false;
	return {
		spec,
		write(pcm) {
			if (killed || ended || done) return;
			if (spec.wavHeader && !headerSent) {
				headerSent = true;
				child.stdin?.write(streamingWavHeader(sampleRate));
			}
			child.stdin?.write(pcm);
		},
		end() {
			if (killed || ended) return;
			ended = true;
			if (spec.wavHeader && !headerSent) {
				headerSent = true;
				child.stdin?.write(streamingWavHeader(sampleRate));
			}
			child.stdin?.end();
		},
		kill() {
			if (killed || done) return;
			killed = true;
			child.stdin?.destroy();
			child.kill("SIGTERM");
			const t = setTimeout(() => {
				if (!done) child.kill("SIGKILL");
			}, grace);
			t.unref();
			void closed.then(() => clearTimeout(t));
		},
		closed,
	};
}
