/**
 * Fake companion app: stands in for the Android app on the other end of the handsfree bridge (protocol.ts) so the
 * whole voice loop can be exercised on the desktop through the Android adapters. No audio, no mic.
 *
 *   node scripts/fake-companion.ts [--socket <path>] [--token <t>] [--speak-ms <n>] [--no-auto]
 *
 * prints the two env vars to start pi with:
 *
 *   HANDSFREE_BRIDGE_SOCKET=<path> HANDSFREE_BRIDGE_TOKEN=<token> pi
 *
 * then type commands here: press | cancel | say <text> | silence | level <0..1> | finish | error <msg> |
 * drop | status | quit. `--no-auto` stops the fake from "playing" speech by itself (use `finish`).
 *
 * Also imported by the contract tests: `createFakeCompanion()` is the same app, driven from code.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkSocketPath, wrapSocket, type Acceptor, type Link, type LinkHandlers } from "../adapters/android/link.ts";
import { ENV_SOCKET, ENV_TOKEN, PROTOCOL, parseHello, parseLine, type ToApp } from "../adapters/android/protocol.ts";
import type { ListenerEvent, SpeakerEvent, TriggerEvent } from "../core/types.ts";

export interface FakeCompanionOptions {
	token?: string;
	/** Play speech by itself: `speak` -> started, one progress per chunk, finished after `speakMs`. Default false (the driver finishes). */
	autoSpeak?: boolean;
	speakMs?: number;
	/** Handshake deadline for a connection that sent nothing (real timers). */
	helloTimeoutMs?: number;
	log?(line: string): void;
}

export interface FakeJob {
	id: number;
	chunks: { text: string; language: string; voice?: number; pauseAfterMs?: number }[];
}

export interface FakeCompanion {
	readonly token: string;
	/** Everything pi sent after the handshake, in order. */
	readonly received: ToApp[];
	/** Hello lines that were refused (reason). */
	readonly refusals: string[];
	connected(): boolean;
	/** For `memoryConnect`. */
	acceptor: Acceptor;
	listenUnix(path: string): Promise<void>;
	/** Closes the live connection from the app side (bridge loss). */
	drop(): void;
	/** Send a raw app message (any `t`); false when nobody is connected. */
	sendRaw(msg: object): boolean;
	close(): Promise<void>;
	/** Same surface as the core test fakes, so the core scenarios can drive the phone side unchanged. */
	listener: {
		readonly calls: string[];
		readonly capturing: boolean;
		say(text: string, language?: string, confidence?: number): void;
		emit(e: ListenerEvent): void;
		/** The next `listen-start` is answered with a `listen-error` (mic busy, permission missing...). */
		failNextStart(message: string): void;
	};
	speaker: {
		readonly jobs: FakeJob[];
		readonly cancels: number;
		readonly active: boolean;
		readonly last: FakeJob;
		finish(): void;
		fail(message: string): void;
		emit(e: SpeakerEvent): void;
	};
	trigger: { press(): void; cancel(): void; emit(e: TriggerEvent): void };
	/** Last prompt-state / status seen. */
	readonly prompt: { open: boolean; prompt?: unknown } | undefined;
	readonly status: { phase: string; detail?: string } | undefined;
}

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();
const tokenOk = (given: string, want: string): boolean => timingSafeEqual(digest(given), digest(want));

export function createFakeCompanion(o: FakeCompanionOptions = {}): FakeCompanion {
	const token = o.token ?? randomBytes(24).toString("hex");
	const log = o.log ?? (() => {});
	const received: ToApp[] = [];
	const refusals: string[] = [];
	const calls: string[] = [];
	const jobs: FakeJob[] = [];
	let cancels = 0;
	let active = false;
	let capturing = false;
	let failStart: string | undefined;
	let live: Link | undefined;
	let server: net.Server | undefined;
	let sockets = new Set<net.Socket>();
	let prompt: FakeCompanion["prompt"];
	let status: FakeCompanion["status"];
	const timers = new Set<ReturnType<typeof setTimeout>>();

	const send = (msg: object): boolean => {
		if (!live) return false;
		live.write(msg);
		return true;
	};

	const onFromPi = (m: ToApp): void => {
		received.push(m);
		switch (m.t) {
			case "listen-start":
				calls.push("start");
				capturing = true;
				if (failStart !== undefined) {
					const message = failStart;
					failStart = undefined;
					capturing = false;
					send({ t: "listen-error", message });
				}
				break;
			case "listen-stop":
				calls.push("stop");
				capturing = false;
				break;
			case "listen-cancel":
				calls.push("cancel");
				capturing = false;
				break;
			case "speak": {
				jobs.push({ id: m.id, chunks: m.chunks });
				active = true;
				if (o.autoSpeak) {
					send({ t: "speak-started", id: m.id });
					const timer = setTimeout(() => {
						timers.delete(timer);
						if (!active || jobs[jobs.length - 1]?.id !== m.id) return;
						m.chunks.forEach((_c, index) => send({ t: "speak-progress", id: m.id, index }));
						active = false;
						send({ t: "speak-finished", id: m.id });
					}, o.speakMs ?? 1500);
					timers.add(timer);
				}
				break;
			}
			case "speak-cancel":
				cancels++;
				active = false;
				break;
			case "prompt-state":
				prompt = { open: m.open, prompt: m.prompt };
				break;
			case "status":
				status = { phase: m.phase, detail: m.detail };
				break;
		}
		log(`<- ${JSON.stringify(m)}`);
	};

	const acceptor: Acceptor = () => {
		let link: Link | undefined;
		let authed = false;
		let closed = false;
		let helloTimer: ReturnType<typeof setTimeout> | undefined;
		const refuse = (reason: string): void => {
			refusals.push(reason);
			log(`refused: ${reason}`);
			link?.write({ t: "refused", reason });
			link?.close();
		};
		const h: LinkHandlers & { attach(l: Link): void } = {
			attach(l) {
				link = l;
				if (o.helloTimeoutMs) helloTimer = setTimeout(() => !authed && refuse("hello timed out"), o.helloTimeoutMs);
			},
			onLine(line) {
				const obj = parseLine(line);
				if (!authed) {
					const hello = obj ? parseHello(obj) : undefined;
					if (!hello) return refuse("hello required first");
					if (hello.proto !== PROTOCOL) return refuse(`unsupported protocol "${hello.proto}", want "${PROTOCOL}"`);
					if (!hello.token || !tokenOk(hello.token, token)) return refuse("bad or missing token");
					authed = true;
					if (helloTimer) clearTimeout(helloTimer);
					if (live && live !== link) live.close(); // one pi at a time: a reconnect replaces a half-dead link
					live = link;
					link?.write({ t: "welcome", proto: PROTOCOL, app: "fake-companion" });
					log("pi connected");
					return;
				}
				if (!obj) return;
				onFromPi(obj as unknown as ToApp);
			},
			onClose() {
				if (closed) return;
				closed = true;
				if (helloTimer) clearTimeout(helloTimer);
				if (live === link) {
					live = undefined;
					if (active) active = false;
					capturing = false;
					log("pi disconnected");
				}
			},
		};
		return h;
	};

	const emitListener = (e: ListenerEvent): void => {
		if (e.type === "transcript") {
			capturing = false;
			send({ t: "transcript", text: e.transcript.text, language: e.transcript.language, confidence: e.transcript.confidence });
		} else if (e.type === "level") send({ t: "level", level: e.level });
		else if (e.type === "utterance-end") send({ t: "utterance-end" });
		else {
			capturing = false;
			send({ t: "listen-error", message: e.message });
		}
	};
	const emitSpeaker = (e: SpeakerEvent): void => {
		if (e.type === "started") send({ t: "speak-started", id: e.jobId });
		else if (e.type === "chunk-done") send({ t: "speak-progress", id: e.jobId, index: e.index });
		else if (e.type === "finished") {
			active = false;
			send({ t: "speak-finished", id: e.jobId });
		} else {
			active = false;
			send({ t: "speak-error", id: e.jobId, message: e.message });
		}
	};
	const lastJob = (): FakeJob => jobs[jobs.length - 1]!;

	return {
		token,
		received,
		refusals,
		connected: () => live !== undefined,
		acceptor,
		listenUnix(path) {
			server = net.createServer((sock) => {
				sockets.add(sock);
				sock.on("close", () => sockets.delete(sock));
				const h = acceptor();
				h.attach(wrapSocket(sock, h));
			});
			return new Promise((resolve, reject) => {
				server!.once("error", reject);
				server!.listen(path, () => {
					try {
						chmodSync(path, 0o600);
					} catch {
						// best effort: the directory is 0700 anyway
					}
					resolve();
				});
			});
		},
		drop: () => live?.close(),
		sendRaw: send,
		async close() {
			for (const t of timers) clearTimeout(t);
			timers.clear();
			live?.close();
			for (const s of sockets) s.destroy();
			sockets = new Set();
			if (server) await new Promise<void>((r) => server!.close(() => r()));
			server = undefined;
		},
		listener: {
			calls,
			get capturing() {
				return capturing;
			},
			say(text, language = "en", confidence = 0.9) {
				emitListener({ type: "transcript", transcript: { text, language, confidence } });
			},
			emit: emitListener,
			failNextStart(message) {
				failStart = message;
			},
		},
		speaker: {
			jobs,
			get cancels() {
				return cancels;
			},
			get active() {
				return active;
			},
			get last() {
				return lastJob();
			},
			finish: () => emitSpeaker({ type: "finished", jobId: lastJob().id }),
			fail: (message) => emitSpeaker({ type: "error", jobId: lastJob().id, message }),
			emit: emitSpeaker,
		},
		trigger: {
			press: () => void send({ t: "ptt-toggle" }),
			cancel: () => void send({ t: "ptt-cancel" }),
			emit: (e) => void send({ t: e.type === "press" ? "ptt-toggle" : "ptt-cancel" }),
		},
		get prompt() {
			return prompt;
		},
		get status() {
			return status;
		},
	};
}

// ------------------------------------------------------------ CLI

async function main(argv: string[]): Promise<void> {
	const arg = (name: string): string | undefined => {
		const i = argv.indexOf(name);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const dir = arg("--socket") ? undefined : mkdtempSync(join(tmpdir(), "handsfree-fake-companion-"));
	const path = arg("--socket") ?? join(dir!, "hf.sock");
	const speakMs = Number(arg("--speak-ms") ?? 1500);
	const companion = createFakeCompanion({
		token: arg("--token"),
		autoSpeak: !argv.includes("--no-auto"),
		speakMs: Number.isFinite(speakMs) ? speakMs : 1500,
		helloTimeoutMs: 3000,
		log: (l) => console.log(l),
	});
	if (existsSync(path)) rmSync(path); // a stale socket file of a previous run
	await companion.listenUnix(path);
	const untrusted = checkSocketPath(path);
	if (untrusted) console.log(`warning: pi will refuse this socket: ${untrusted.reason}\n(use a private directory: mode 0700, owned by you)`);
	console.log(`fake companion listening. Start pi with:\n  ${ENV_SOCKET}=${path} ${ENV_TOKEN}=${companion.token} pi\n`);
	console.log("commands: press | cancel | say <text> | silence | level <0..1> | finish | error <msg> | drop | status | quit");
	const done = (): void => {
		void companion.close().then(() => {
			if (dir) rmSync(dir, { recursive: true, force: true });
			process.exit(0);
		});
	};
	process.on("SIGINT", done);
	const rl = createInterface({ input: process.stdin });
	rl.on("close", done);
	rl.on("line", (raw) => {
		const [verb = "", ...rest] = raw.trim().split(/\s+/);
		const text = rest.join(" ");
		switch (verb.toLowerCase()) {
			case "press":
				return void companion.trigger.press();
			case "cancel":
				return void companion.trigger.cancel();
			case "say":
				return companion.listener.say(text);
			case "silence":
				return companion.listener.emit({ type: "utterance-end" });
			case "level":
				return companion.listener.emit({ type: "level", level: Number(text) || 0 });
			case "finish":
				return companion.speaker.jobs.length ? companion.speaker.finish() : console.log("nothing to finish");
			case "error":
				return companion.listener.emit({ type: "error", message: text || "fake mic error" });
			case "drop":
				return companion.drop();
			case "status":
				return console.log(JSON.stringify({ connected: companion.connected(), status: companion.status, prompt: companion.prompt, refusals: companion.refusals }));
			case "quit":
				return done();
			default:
				console.log("unknown command");
		}
	});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) void main(process.argv.slice(2));
